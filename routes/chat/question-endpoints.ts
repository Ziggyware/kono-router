/** Question answer/reattach endpoints for the wait-for-human gate
 *  (routes/chat/ask-user-gate.ts), split from routes/chat/runs.ts for
 *  cohesive size. Owner-checked exactly like patch-decision: a foreign
 *  owner sees 404, indistinguishable from an unknown run. */
import { honoApp } from "../../state.ts";
import { loadRunSummary } from "./checkpoint.ts";
import { ownerKey } from "../protocols/shared.ts";
import {
  answerQuestion,
  expireQuestion,
  listRunQuestions,
  readQuestion,
  type QuestionRecord,
} from "./ask-user-gate.ts";

const JSON_HEADERS = { "Content-Type": "application/json" };

/** Wire shape for a question record (never leaks the owner key). */
export function publicQuestion(r: QuestionRecord) {
  return {
    call_id: r.callId, question: r.question, options: r.options,
    kind: r.kind, status: r.status,
    ...(r.status === "answered" ? { answer: r.answer ?? "" } : {}),
    expires_at: r.expiresAt,
    timeout_ms: r.expiresAt > 0 ? Math.max(0, r.expiresAt - Date.now()) : 0,
  };
}

export function registerQuestionEndpoints() {
  // Answer a held ask_user question. Owner-checked like patch-decision
  // (foreign owner sees 404); the record itself transitions exactly
  // once, so a duplicate/stale tap is a 409, never a second answer.
  honoApp.post("/v1/chat/runs/:id/question-answer", async (c) => {
    const id = c.req.param("id");
    const owner = await ownerKey(c);
    const body = await c.req.json().catch(() => ({})) as {
      call_id?: unknown; answer?: unknown; skipped?: unknown;
    };
    const callId = typeof body.call_id === "string" ? body.call_id.trim() : "";
    const skipped = body.skipped === true;
    const answer = typeof body.answer === "string" ? body.answer : undefined;
    if (!callId || callId.length > 200 || (!skipped && !(answer ?? "").trim())) {
      return c.json({
        error: { message: "question-answer requires call_id and a non-empty answer, or skipped:true", code: "question_invalid" },
      }, 400, JSON_HEADERS);
    }
    // Owner check: the run summary, or — if the checkpoint prefix save
    // has not landed yet — the question record itself, whose owner is
    // equally authoritative. A foreign owner sees 404 either way.
    const summary = await loadRunSummary(id);
    if (!summary || summary.owner !== owner) {
      const record = await readQuestion(id, callId);
      if (!record || record.owner !== owner) {
        return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
      }
    }
    const outcome = await answerQuestion({ runId: id, callId, owner, answer, skipped });
    if (!outcome.ok) {
      const status = outcome.code === "question_not_found" ? 404
        : outcome.code === "question_invalid" ? 400 : 409;
      return c.json({
        error: {
          message: outcome.code === "question_not_found" ? "Question not found"
            : outcome.code === "question_expired" ? "Question timed out before the answer arrived"
            : outcome.code === "question_already_resolved" ? "Question already resolved"
            : "Invalid answer",
          code: outcome.code,
        },
        ...(outcome.record ? { question: publicQuestion(outcome.record) } : {}),
      }, status, JSON_HEADERS);
    }
    return c.json({ ok: true, run_id: id, question: publicQuestion(outcome.record) }, 200, JSON_HEADERS);
  });

  // Reattach listing: this run's questions (pending first-class), so a
  // reloaded dashboard can re-show a card the stream frame carried.
  honoApp.get("/v1/chat/runs/:id/questions", async (c) => {
    const id = c.req.param("id");
    const owner = await ownerKey(c);
    const summary = await loadRunSummary(id);
    if (!summary || summary.owner !== owner) {
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    const questions = await listRunQuestions(id);
    for (const q of questions) {
      if (q.status === "pending" && q.expiresAt > 0 && Date.now() >= q.expiresAt) {
        await expireQuestion(id, q.callId);
      }
    }
    const fresh = await listRunQuestions(id);
    return c.json({ run_id: id, questions: fresh.map(publicQuestion) }, 200, JSON_HEADERS);
  });

}
