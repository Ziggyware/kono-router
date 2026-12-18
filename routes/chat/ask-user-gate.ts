/** Wait-for-human gate for the ask_user tool (Packet A).
 *
 * Mirrors the patch hold gate (routes/chat/patch-gate.ts) but stronger,
 * because a question must survive a restart and must never be answered
 * twice:
 *
 *   1. open — the stream loop persists a pending question record in KV
 *      (keyed run + call id, owner-scoped, with an expiry) BEFORE it
 *      suspends, and checkpoints the run with the dangling ask_user call
 *      in messages[];
 *   2. ask — an SSE `question` frame carries the card to the chat UI
 *      (tappable options + free text + Skip, ui/chat-question-gate.js);
 *   3. answer — the user posts to POST /v1/chat/runs/:id/question-answer;
 *      the record transitions pending -> answered|skipped exactly once
 *      via a KV atomic check-and-set, so a duplicate/stale tap is a 409,
 *      never a second answer;
 *   4. resume — the suspended loop polls the record and resumes with the
 *      answer as the ask_user tool result. On expiry the record becomes
 *      timed_out (same CAS, so answer-vs-timeout has exactly one winner)
 *      and the model receives an explicit timed-out result — the run
 *      never hangs forever and never mistakes silence for an answer.
 *
 * Restart semantics (explicit): the record and the checkpoint are both
 * in KV, so a restart loses neither. If the process dies while waiting,
 * the run's checkpoint holds the dangling ask_user call; POST resume
 * refuses with 409 `question_pending` (carrying the question) while the
 * question is still answerable, and once it is answered/skipped/timed
 * out the resume injects that outcome as the tool result for the exact
 * call id (routes/chat/runs.ts buildResumeMessages). An answer is
 * therefore never silently lost and never applied twice.
 *
 * Opt-in per request (`kono_ask_user: true`, sent by the dashboard),
 * exactly like kono_patch_approval: API clients that do not send it keep
 * the record-only acknowledgement, and the buffered path never gates
 * (a question needs a live SSE stream to show). Client-owned ask_user
 * calls (declared in the request `tools` array) are never held — the
 * router does not execute them. */

import { askUserMs } from "../../engine/deadline.ts";
import { kv } from "../../state.ts";
import { normalizeAskUserArgs, type AskUserKind } from "../../toolbox/ask-user.ts";
import type { ToolRoundOutcome } from "../chat-dispatch.ts";

/** Records outlive the wait so a post-restart resume can still read the
 *  outcome; same 7-day horizon as run checkpoints. */
export const QUESTION_RECORD_TTL_MS = 7 * 24 * 60 * 60_000;
export const QUESTION_ANSWER_MAX = 4000;

export type QuestionStatus = "pending" | "answered" | "skipped" | "timed_out";

export interface QuestionRecord {
  runId: string;
  callId: string;
  /** sha256 owner key (routes/protocols/shared.ts ownerKey). */
  owner: string;
  question: string;
  options: string[];
  kind: AskUserKind;
  status: QuestionStatus;
  answer?: string;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number;
}

export interface QuestionCall {
  id: string;
  name: string;
  arguments: string;
}

/** Explicit opt-in only: the gate never engages unless the caller asked. */
export function askUserGateEnabled(body: unknown): boolean {
  return !!body && typeof body === "object" &&
    (body as Record<string, unknown>).kono_ask_user === true;
}

export function isAskUserCall(name: string): boolean {
  return name === "ask_user";
}

export function questionKey(runId: string, callId: string): Deno.KvKey {
  return ["kono_question_v1", runId, callId];
}

function isRecord(v: unknown): v is QuestionRecord {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return typeof r.runId === "string" && typeof r.callId === "string" &&
    typeof r.owner === "string" && typeof r.question === "string" &&
    (r.status === "pending" || r.status === "answered" ||
      r.status === "skipped" || r.status === "timed_out") &&
    typeof r.expiresAt === "number";
}

export async function readQuestion(
  runId: string,
  callId: string,
): Promise<QuestionRecord | null> {
  const value = (await kv.get(questionKey(runId, callId))).value;
  return isRecord(value) ? value : null;
}

/** All question records for a run (resume guard + reattach listing). */
export async function listRunQuestions(runId: string): Promise<QuestionRecord[]> {
  const out: QuestionRecord[] = [];
  for await (const entry of kv.list({ prefix: ["kono_question_v1", runId] })) {
    if (isRecord(entry.value)) out.push(entry.value);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Persist a pending question before suspending. Idempotent per
 * (run, call): re-opening the same call (a replayed round after a
 * restart) returns the EXISTING record — answered stays answered, a
 * pending question keeps its original expiry — so a question can never
 * be re-armed or double-asked under one call id. Throws only when the
 * model's arguments are invalid; the caller then executes the call
 * normally so the model sees the real validation error.
 */
export async function openQuestion(opts: {
  runId: string;
  owner: string;
  call: QuestionCall;
  timeoutMs?: number;
  now?: number;
}): Promise<QuestionRecord> {
  const args = normalizeAskUserArgs(JSON.parse(opts.call.arguments || "{}"));
  const now = opts.now ?? Date.now();
  const record: QuestionRecord = {
    runId: opts.runId,
    callId: opts.call.id,
    owner: opts.owner,
    question: args.question,
    options: args.options ?? [],
    kind: args.kind ?? (args.options ? "choice" : "free_text"),
    status: "pending",
    createdAt: now,
    // 0 = park indefinitely (default); never expires on silence.
    expiresAt: (opts.timeoutMs ?? askUserMs()) > 0 ? now + (opts.timeoutMs ?? askUserMs()) : 0,
  };
  const key = questionKey(opts.runId, opts.call.id);
  const existing = await kv.get(key);
  if (isRecord(existing.value)) return existing.value;
  const committed = await kv.atomic().check(existing).set(key, record, {
    expireIn: QUESTION_RECORD_TTL_MS,
  }).commit();
  if (committed.ok) return record;
  // Lost a create race: the winner's record is the question.
  const winner = await readQuestion(opts.runId, opts.call.id);
  if (winner) return winner;
  throw new Error("ask_user question could not be recorded");
}

export type AnswerOutcome =
  | { ok: true; record: QuestionRecord }
  | { ok: false; code: "question_not_found" | "question_already_resolved" | "question_expired" | "question_invalid"; record?: QuestionRecord };

/**
 * Record the human's answer exactly once. Owner must match the record
 * (the endpoint also checks run ownership; a foreign owner sees the
 * same not-found as an unknown question). A second answer, an answer
 * after skip/timeout, and an answer after expiry are all rejected —
 * the first resolution is the only one the model ever sees. Expiry is
 * applied lazily here too: answering an expired pending question marks
 * it timed_out (CAS) and rejects.
 */
export async function answerQuestion(opts: {
  runId: string;
  callId: string;
  owner: string;
  answer?: string;
  skipped?: boolean;
  now?: number;
}): Promise<AnswerOutcome> {
  const answer = typeof opts.answer === "string" ? opts.answer.trim() : "";
  if (!opts.skipped && (!answer || answer.length > QUESTION_ANSWER_MAX)) {
    return { ok: false, code: "question_invalid" };
  }
  const key = questionKey(opts.runId, opts.callId);
  for (let attempt = 0; attempt < 4; attempt++) {
    const entry = await kv.get(key);
    const record = isRecord(entry.value) ? entry.value : null;
    if (!record || record.owner !== opts.owner) {
      return { ok: false, code: "question_not_found" };
    }
    if (record.status !== "pending") {
      return { ok: false, code: "question_already_resolved", record };
    }
    const now = opts.now ?? Date.now();
    const expired = record.expiresAt > 0 && now >= record.expiresAt;
    const next: QuestionRecord = expired
      ? { ...record, status: "timed_out", resolvedAt: now }
      : {
        ...record,
        status: opts.skipped ? "skipped" : "answered",
        ...(opts.skipped ? {} : { answer }),
        resolvedAt: now,
      };
    const committed = await kv.atomic().check(entry).set(key, next, {
      expireIn: QUESTION_RECORD_TTL_MS,
    }).commit();
    if (!committed.ok) continue; // CAS lost: re-read and re-decide
    return expired
      ? { ok: false, code: "question_expired", record: next }
      : { ok: true, record: next };
  }
  const record = await readQuestion(opts.runId, opts.callId);
  return record && record.status !== "pending"
    ? { ok: false, code: "question_already_resolved", record }
    : { ok: false, code: "question_invalid", ...(record ? { record } : {}) };
}

/** Mark a pending question timed_out (CAS; an answer racing the expiry
 *  wins and is returned instead). Returns the resolved record, or null
 *  when no such question exists. */
export async function expireQuestion(
  runId: string,
  callId: string,
  now = Date.now(),
): Promise<QuestionRecord | null> {
  const key = questionKey(runId, callId);
  for (let attempt = 0; attempt < 4; attempt++) {
    const entry = await kv.get(key);
    const record = isRecord(entry.value) ? entry.value : null;
    if (!record) return null;
    if (record.status !== "pending") return record;
    const next: QuestionRecord = { ...record, status: "timed_out", resolvedAt: now };
    const committed = await kv.atomic().check(entry).set(key, next, {
      expireIn: QUESTION_RECORD_TTL_MS,
    }).commit();
    if (committed.ok) return next;
  }
  return await readQuestion(runId, callId);
}

/**
 * Suspend until the question resolves or expires. Polls the persisted
 * record (so an answer posted to any process sharing the KV unblocks
 * this loop). An aborted signal throws and leaves the record pending —
 * a disconnect/restart does not fabricate a timeout; the question
 * stays answerable until its real expiry, then resume injects the
 * outcome. Expiry resolves as timed_out, never as an answer.
 */
export async function waitForAnswer(
  runId: string,
  callId: string,
  opts: { pollMs?: number; signal?: AbortSignal } = {},
): Promise<QuestionRecord> {
  const pollMs = Math.max(5, Math.min(2_000, opts.pollMs ?? 500));
  const aborted = new Promise<never>((_resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted"));
    } else {
      opts.signal?.addEventListener("abort", () =>
        reject(opts.signal!.reason instanceof Error ? opts.signal!.reason : new Error("aborted")), { once: true });
    }
  });
  aborted.catch(() => {});
  for (;;) {
    opts.signal?.throwIfAborted();
    const record = await readQuestion(runId, callId).catch(() => null);
    if (record && record.status !== "pending") return record;
    if (record && record.expiresAt > 0 && Date.now() >= record.expiresAt) {
      const expired = await expireQuestion(runId, callId);
      if (expired) return expired;
    }
    const remaining = record && record.expiresAt > 0 ? Math.max(0, record.expiresAt - Date.now()) : pollMs;
    await Promise.race([
      new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(5, remaining)))),
      aborted,
    ]);
  }
}

/** The ask_user tool result the model receives for a resolved question.
 *  Answered carries the human's words verbatim; skipped/timed_out are
 *  explicit non-answers the model must plan around, never retry blindly. */
export function questionResultContent(record: QuestionRecord): string {
  if (record.status === "answered") {
    return JSON.stringify({
      answered: true,
      question: record.question,
      answer: record.answer ?? "",
      note: "The user answered this question directly. Use their answer and continue.",
    });
  }
  if (record.status === "skipped") {
    return JSON.stringify({
      answered: false,
      skipped: true,
      question: record.question,
      answer: null,
      note: "The user skipped this question. Do not ask it again; proceed with your best judgment and state the assumption you made.",
    });
  }
  return JSON.stringify({
    answered: false,
    timed_out: true,
    question: record.question,
    answer: null,
    note: "The user did not answer within the time limit. This is NOT an answer and NOT approval. Do not re-ask the same question in this turn; proceed with your best judgment, state the assumption, or stop and explain what you need.",
  });
}

/** Splice resolved ask_user results back into a tool-round outcome in
 *  original call order (twin of mergeGatedOutcome for patches). */
export function mergeQuestionOutcome(
  outcome: ToolRoundOutcome,
  roundCalls: QuestionCall[],
  resolved: Map<string, QuestionRecord>,
): ToolRoundOutcome {
  if (resolved.size === 0) return outcome;
  const messageById = new Map(outcome.messages.map((m) => [String((m as Record<string, unknown>).tool_call_id ?? ""), m]));
  const executedById = new Map(outcome.executed.map((e) => [e.id, e]));
  const messages: ToolRoundOutcome["messages"] = [];
  const executed: ToolRoundOutcome["executed"] = [];
  for (const call of roundCalls) {
    const record = resolved.get(call.id);
    if (record) {
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: questionResultContent(record),
      });
      executed.push({
        id: call.id,
        name: call.name,
        ok: true,
        ms: Math.max(0, (record.resolvedAt ?? record.createdAt) - record.createdAt),
        repaired: false,
      });
      continue;
    }
    const message = messageById.get(call.id);
    if (message) messages.push(message);
    const entry = executedById.get(call.id);
    if (entry) executed.push(entry);
  }
  return { loop: outcome.loop, messages, executed, ...(outcome.readLoop ? { readLoop: true } : {}), ...(outcome.loopNote ? { loopNote: outcome.loopNote } : {}) };
}
