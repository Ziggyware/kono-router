/**
 * routes/chat/runs.ts — run resume / re-attach endpoints.
 *
 *   GET  /v1/chat/runs/:id/resume     (status + checkpoint summary)
 *   POST /v1/chat/runs/:id/resume     (claim the run, continue it as SSE under the SAME run id)
 *   POST /v1/chat/runs/:id/reconcile  (operator reconciliation for a live-claimed run)
 *
 * Auth is the same Bearer/free-tier gate as chat: the /v1/* middleware in
 * main.ts already applies to these routes, so nothing extra is enforced
 * here beyond per-run ownership (ownerKey, routes/protocols/shared.ts).
 * A foreign owner sees 404 — indistinguishable from an unknown run.
 *
 * Resume semantics (the durable-checkpoint contract):
 * - The run is claimed first (claimRunCheckpoint). A live holder's run
 *   refuses with 409 `run_claimed`; a completed run refuses with 409
 *   `run_completed`. Nothing is overwritten silently.
 * - Executed work is never replayed: the resume payload carries messages[]
 *   verbatim, including executed tool results. Pending calls (result
 *   unknown) are never re-executed and no tool result is fabricated for
 *   them — a dangling assistant tool_calls block is stripped from the
 *   payload and the call is recorded pending so the model re-decides it
 *   with a fresh call id.
 * - A cut-off attempt's retained text is salvaged, never discarded: the
 *   checkpoint's streamedText becomes the assistant's last word, followed
 *   by a continue nudge, and the resume SSE frame carries its exact
 *   UTF-8 byte offset so the client re-attaches there.
 * - The continuation runs through the normal chat pipeline as an internal
 *   call (honoApp.request, mirroring routes/protocols/shared.ts
 *   internalCall: identity headers forwarded, x-forwarded-for pinned to
 *   the caller, x-kono-depth bumped) with x-kono-run-id set so the
 *   resumed turn checkpoints under the SAME run id, and x-kono-run-claim
 *   set so its saves pass the claim fence the resume just established.
 * - Each resumed turn still respects the per-turn output budget
 *   (resolveMaxTokens from the single sampling policy, engine/sampling.ts:
 *   the budget applies only when the caller did not request max_tokens);
 *   a "length" finish continues as a new turn under the same run id via
 *   the chat loops, never by extending one response.
 */
import { DEFAULT_MODEL_ID } from "../../constants.ts";
import { resolveMaxTokens, turnOutputBudget } from "../../engine/sampling.ts";
import { honoApp, kv } from "../../state.ts";
import {
  checkpointPersistence,
  checkpointSseFrame,
  loadRunSummary,
  utf8ByteLength,
} from "./checkpoint.ts";
import { claimRunCheckpoint, reconcileRunCheckpoint, releaseRunClaim, resumeMessages } from "./checkpoint-resume.ts";
import { recordPatchDecision } from "./patch-gate.ts";
import {
  expireQuestion,
  listRunQuestions,
  questionResultContent,
  type QuestionRecord,
} from "./ask-user-gate.ts";
import { publicQuestion, registerQuestionEndpoints } from "./question-endpoints.ts";
import { isManifest, loadRunCheckpoint, manifestToSummary, RUN_CHECKPOINT_KEY } from "./checkpoint-store.ts";
import type { Manifest } from "./checkpoint-store.ts";
import type { PendingToolCall, RunCheckpoint } from "./checkpoint.ts";
import { ownerKey } from "../protocols/shared.ts";
import { parseStructuredToolCall } from "../../tool-plane/call-parser.ts";

const JSON_HEADERS = { "Content-Type": "application/json" };

export interface ResumeMessages {
  messages: unknown[];
  pending: PendingToolCall[];
  byteOffset: number;
}

type AnyMessage = Record<string, unknown>;

/** True when an assistant message's tool_calls have no tool result after them. */
function danglingCalls(messages: unknown[]): PendingToolCall[] {
  const out: PendingToolCall[] = [];
  const list = messages as AnyMessage[];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    const resultIds = new Set(
      list.slice(i + 1).filter((x) => x?.role === "tool").map((x) => String(x.tool_call_id ?? "")),
    );
    for (const raw of m.tool_calls as AnyMessage[]) {
      // Canonical native-dialect parse, dangling-scan policy: ids and names
      // stringified, name falls back to "tool", arguments render as text.
      const call = parseStructuredToolCall(raw, {
        requirePlainObject: false,
        requireName: false,
        stringifyId: true,
        stringifyName: true,
        nameKeys: ["nested-function.name", "name"],
        nameFallback: "tool",
        argumentKeys: ["nested-function.arguments"],
        defaultArguments: "",
      });
      const id = call?.id ?? "";
      if (!id || resultIds.has(id)) continue;
      out.push({
        id,
        name: call!.name,
        arguments: typeof call!.arguments === "string" ? call!.arguments : "",
        round: 0,
        state: "pending",
        note: "interrupted: call issued but no result was recorded; re-decide with a fresh call id",
      });
    }
  }
  return out;
}

/**
 * Build the message list a resumed turn sends upstream.
 *
 * - Executed history verbatim (tool results included).
 * - Dangling tool_calls (no result recorded) are stripped from the payload
 *   and recorded pending — never re-executed, never given a fabricated result.
 * - Pending calls are described in a system note so the model re-decides
 *   them with fresh call ids instead of assuming they ran.
 * - Salvaged streamedText becomes the assistant's last word, followed by
 *   a continue nudge — the resume's starting text, never discarded.
 */
export function buildResumeMessages(
  cp: RunCheckpoint,
  resolvedQuestions?: Map<string, QuestionRecord>,
): ResumeMessages {
  const { messages: verbatim, pending: recorded } = resumeMessages(cp);
  const messages = verbatim as AnyMessage[];
  const dangling = danglingCalls(messages);
  // A dangling ask_user call whose question already resolved (answered,
  // skipped, or timed out — possibly after a restart killed the waiting
  // loop) is NOT pending and NOT fabricated: the persisted outcome is
  // injected as its tool result against the exact call id, exactly once.
  const injected = new Map<string, QuestionRecord>();
  for (const p of dangling) {
    const record = resolvedQuestions?.get(p.id);
    if (record && record.status !== "pending" && p.name === "ask_user") {
      injected.set(p.id, record);
    }
  }
  const pending: PendingToolCall[] = [
    ...recorded.filter((p) => !injected.has(p.id)),
    ...dangling.filter((p) => !injected.has(p.id)),
  ];
  const danglingIds = new Set(
    dangling.filter((p) => !injected.has(p.id)).map((p) => p.id),
  );
  // Strip dangling tool_calls from assistant messages (checkpoint stays verbatim).
  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    const kept = (m.tool_calls as AnyMessage[]).filter((t) => !danglingIds.has(String(t?.id ?? "")));
    if (kept.length === 0) delete m.tool_calls;
    else m.tool_calls = kept;
  }
  // Inject resolved question outcomes directly after their assistant
  // message, keeping the tool block contiguous and exactly joined.
  if (injected.size > 0) {
    const withResults: AnyMessage[] = [];
    for (const m of messages) {
      withResults.push(m);
      if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
      for (const t of m.tool_calls as AnyMessage[]) {
        const record = injected.get(String(t?.id ?? ""));
        if (record) {
          withResults.push({
            role: "tool",
            tool_call_id: record.callId,
            name: "ask_user",
            content: questionResultContent(record),
          });
        }
      }
    }
    messages.length = 0;
    messages.push(...withResults);
  }
  if (pending.length > 0) {
    messages.push({
      role: "system",
      content: "Interrupted tool calls — their results are UNKNOWN, never assume they ran, and never re-issue them with the same call id:\n" +
        pending.map((p) => `- ${p.name} (${p.id}): re-decide this call with a fresh call id, or continue without it.`).join("\n"),
    });
  }
  if (cp.streamedText) {
    messages.push({ role: "assistant", content: cp.streamedText });
    messages.push({
      role: "user",
      content: "Continue from exactly where you stopped; do not repeat what you already wrote.",
    });
  } else if (pending.length === 0) {
    messages.push({
      role: "user",
      content: "Continue the previous turn from the last checkpoint; do not repeat completed work.",
    });
  } else {
    messages.push({
      role: "user",
      content: "The previous attempt was interrupted before the pending tool calls returned. Re-decide them, or continue the answer without them.",
    });
  }
  return { messages, pending, byteOffset: utf8ByteLength(cp.streamedText) };
}

/**
 * The resume request the endpoint sends upstream: the resume message list
 * plus max_tokens resolved by the single sampling policy (resolveMaxTokens,
 * engine/sampling.ts): the per-turn output budget applies only when the
 * caller did not request max_tokens — an explicit request is bounded only
 * by the 32768 ceiling, never clamped to the budget (79b7d04).
 */
export function resumeRequestMessages(opts: {
  messages: unknown[];
  streamedText: string;
  pendingToolCalls: PendingToolCall[];
  maxTokens?: number;
}): { messages: unknown[]; maxTokens: number } {
  const { messages } = buildResumeMessages({
    version: 1,
    runId: "",
    owner: "",
    claim: null,
    status: "checkpointed",
    createdAt: 0,
    updatedAt: 0,
    seq: 0,
    messages: opts.messages,
    toolRound: 0,
    streamedText: opts.streamedText,
    streamedTextByteOffset: utf8ByteLength(opts.streamedText),
    tried: [],
    seenCalls: [],
    pendingToolCalls: opts.pendingToolCalls,
    stallRounds: 0,
    gateRounds: 0,
    lengthTurns: 0,
    lastEventSeq: 0,
    persistent: true,
  });
  return { messages, maxTokens: resolveMaxTokens(opts.maxTokens, turnOutputBudget()) };
}

/** Internal continuation call: identity headers forwarded, caller IP pinned,
 *  depth bumped (internalCall pattern), plus the run id and claim so the
 *  resumed turn checkpoints under the same run and passes its fence. */
// deno-lint-ignore no-explicit-any
type Ctx = any;

async function internalResumeCall(c: Ctx, runId: string, claim: string, toolRound: number, body: unknown): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const h of ["authorization", "x-admin-secret", "x-kono-session", "x-session-id", "traceparent"]) {
    const v = c.req.header(h);
    if (v) headers[h] = v;
  }
  headers["x-forwarded-for"] = c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0].trim() || "127.0.0.1";
  headers["x-kono-depth"] = String((parseInt(c.req.header("x-kono-depth") || c.req.header("x-nokey-depth") || "0", 10) || 0) + 1);
  headers["x-kono-run-id"] = runId;
  headers["x-kono-run-claim"] = claim;
  // Seed the resumed turn's tool round so synthesized call ids
  // (`call_<round>_<index>`) cannot collide with ids the previous holder
  // already issued and checkpointed.
  headers["x-kono-resumed-tool-round"] = String(Math.max(0, Math.floor(toolRound)));
  return await honoApp.request("/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: c.req.raw.signal,
  });
}

/**
 * The caller's own run manifests, most recently updated first.
 * Scans the whole checkpoint prefix with cursor pagination: the store holds
 * one row per run with no owner in the key, so a single bounded fetch can
 * miss the caller's runs once the store grows past the page size (a test
 * suite seeding runs into a shared store proved this at ~1,300 rows).
 * Pages arrive in key order, not time order, so no page can be skipped:
 * the scan runs to exhaustion and then sorts. The store is small
 * (hundreds to low thousands of manifests) and the scan is one list pass;
 * correctness of "my runs are listed" beats saving a page fetch.
 */
export async function listOwnedRunManifests(
  store: Deno.Kv,
  owner: string,
  statusFilter: string[],
  limit: number,
): Promise<Manifest[]> {
  const manifests: Manifest[] = [];
  let cursor: string | undefined;
  for (;;) {
    const iter = store.list({ prefix: [RUN_CHECKPOINT_KEY] }, { limit: 500, cursor });
    for await (const entry of iter) {
      if (isManifest(entry.value)) manifests.push(entry.value);
    }
    const next = (iter as unknown as { cursor?: string }).cursor;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return manifests
    .filter((m) => m.owner === owner)
    .filter((m) => statusFilter.length === 0 || statusFilter.includes(m.status))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
}

/**
 * Collapse identical resumable payloads, newest first wins. During an
 * outage every retry of the same prompt checkpointed a byte-identical
 * run (same messages, same salvaged text, same pending calls), and the
 * reattach banner showed one indistinguishable card per attempt —
 * evicting genuinely different interrupted runs from its page. Only
 * checkpointed/running runs dedupe (completed history is never
 * collapsed); an unreadable payload keeps its own entry rather than
 * risking a false collapse.
 */
async function dedupeResumableManifests(manifests: Manifest[]): Promise<Manifest[]> {
  const seen = new Set<string>();
  const out: Manifest[] = [];
  for (const m of manifests) {
    if (m.status !== "checkpointed" && m.status !== "running") { out.push(m); continue; }
    const cp = await loadRunCheckpoint(m.runId).catch(() => null);
    if (!cp) { out.push(m); continue; }
    // Status is part of the key: a live "running" holder and a
    // "checkpointed" run with the same payload are different lifecycle
    // states, not duplicates of each other.
    const raw = JSON.stringify([m.status, cp.messages, cp.streamedText, cp.pendingToolCalls]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    const key = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

export function registerChatRuns() {
  registerQuestionEndpoints();
  // Discovery for the dashboard reattach banner: the caller's own runs,
  // most recently updated first, each flagged resumable (checkpointed,
  // or running with a stale claim nobody plausibly still holds).
  honoApp.get("/v1/chat/runs", async (c) => {
    const owner = await ownerKey(c);
    const limit = Math.min(50, Math.max(1, Math.floor(Number(c.req.query("limit")) || 20)));
    const statusFilter = (c.req.query("status") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    // Fetch a wider newest-first window than the page size so identical
    // resumable retries can collapse (see dedupeResumableManifests)
    // without shrinking the page; bounded to keep payload loads cheap.
    const fetchLimit = Math.min(200, Math.max(limit * 4, 40));
    const fetched = await listOwnedRunManifests(kv, owner, statusFilter, fetchLimit);
    const manifests = (await dedupeResumableManifests(fetched)).slice(0, limit);
    const now = Date.now();
    const runs = manifests
      .map((m) => ({
        ...manifestToSummary(m),
        resumable: m.status === "checkpointed" || (m.status === "running" && now - m.updatedAt >= 60_000),
      }));
    return c.json({
      runs,
      count: runs.length,
      persistent: checkpointPersistence().persistent,
      storage: checkpointPersistence(),
    }, 200, JSON_HEADERS);
  });

  honoApp.get("/v1/chat/runs/:id", async (c) => {
    const id = c.req.param("id");
    const summary = await loadRunSummary(id);
    const owner = await ownerKey(c);
    if (!summary || summary.owner !== owner) {
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    const body: Record<string, unknown> = {
      run: summary,
      persistent: checkpointPersistence().persistent,
      storage: checkpointPersistence(),
    };
    if (c.req.query("full") === "1") {
      const cp = await loadRunCheckpoint(id);
      if (cp && cp.owner === owner) {
        body.streamed_text = cp.streamedText;
        body.pending_tool_calls = cp.pendingToolCalls;
        body.messages = cp.messages;
      }
    }
    return c.json(body, 200, JSON_HEADERS);
  });

  honoApp.post("/v1/chat/runs/:id/resume", async (c) => {
    const id = c.req.param("id");
    const owner = await ownerKey(c);
    const body = await c.req.json().catch(() => ({})) as {
      mode?: unknown;
      maxTokens?: unknown;
      max_tokens?: unknown;
      stream?: unknown;
    };
    // Wait-for-human: a still-answerable question blocks resume BEFORE
    // any claim — the run is suspended on the human, not interrupted,
    // and claiming it would double-run the turn. The 409 carries the
    // question so the UI can re-show the card (e.g. after a restart or
    // reload); answer it, then resume injects the outcome. Expired
    // pending questions resolve to timed_out here so resume proceeds
    // with that explicit result instead of hanging on a dead question.
    const summary0 = await loadRunSummary(id);
    if (!summary0 || summary0.owner !== owner) {
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    let questions = await listRunQuestions(id);
    if (summary0.status !== "completed") {
      const live = questions.filter((q) => q.status === "pending" && Date.now() < q.expiresAt);
      if (live.length > 0) {
        return c.json({
          error: { message: "Run is waiting for your answer", code: "question_pending" },
          questions: live.map(publicQuestion),
          hint: "Answer via POST /v1/chat/runs/:id/question-answer, then resume.",
        }, 409, JSON_HEADERS);
      }
      for (const q of questions) {
        if (q.status === "pending") await expireQuestion(id, q.callId);
      }
      questions = await listRunQuestions(id);
    }
    const claimed = await claimRunCheckpoint(id, owner);
    if (claimed === null) {
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    if ("ambiguous" in claimed) {
      return c.json({
        error: { message: claimed.reason, code: "run_claimed" },
        hint: "The run is held by a live holder. Wait for it to checkpoint, or reconcile it explicitly via POST /v1/chat/runs/:id/reconcile with a note.",
      }, 409, JSON_HEADERS);
    }
    const { checkpoint: cp, claim } = claimed;
    if (cp.status === "completed") {
      const summary = await loadRunSummary(id);
      return c.json({
        error: { message: "Run already completed", code: "run_completed" },
        run: summary,
      }, 409, JSON_HEADERS);
    }
    const { messages, pending, byteOffset } = buildResumeMessages(
      cp,
      new Map(questions.map((q) => [q.callId, q])),
    );
    const requestedMax = typeof body.maxTokens === "number"
      ? body.maxTokens
      : typeof body.max_tokens === "number"
      ? body.max_tokens
      : undefined;
    const stream = body.mode === "buffered" || body.stream === false ? false : true;
    const completionBody = {
      model: cp.model ?? DEFAULT_MODEL_ID,
      messages,
      stream,
      max_tokens: resolveMaxTokens(requestedMax, turnOutputBudget()),
    };
    let inner: Response;
    try {
      inner = await internalResumeCall(c, id, claim, cp.toolRound, completionBody);
    } catch (e) {
      // The continuation never started — hand the claim straight back so
      // the client's retry can re-claim immediately instead of hitting
      // the 60s run_claimed fence behind a dead holder.
      await releaseRunClaim(id, owner, claim, cp.seq).catch(() => false);
      return c.json({
        error: { message: `Resume continuation failed: ${e instanceof Error ? e.message : String(e)}`, code: "resume_failed" },
        hint: "The checkpoint is saved; retrying the resume continues from the last tool round, no replay.",
      }, 502, JSON_HEADERS);
    }
    const created = Math.floor(Date.now() / 1000);
    const resumeFrame = checkpointSseFrame({
      type: "resume",
      runId: id,
      seq: cp.seq,
      completionId: `chatcmpl-${id}`,
      created,
      model: cp.model ?? DEFAULT_MODEL_ID,
      streamedTextByteOffset: byteOffset,
      status: "checkpointed",
      pendingToolCalls: pending.length ? pending : undefined,
    });
    const resumeInfo = {
      run_id: id,
      seq: cp.seq,
      resumed_from_byte_offset: byteOffset,
      pending_tool_calls: pending,
      persistent: checkpointPersistence().persistent,
    };
    if (!stream) {
      // Buffered continuation: merge the resume marker into the JSON body.
      if (inner.status !== 200) {
        // Rejected before any turn saved progress (edge/host 429, gateway
        // 502/503…): release the claim so the retry is not locked out.
        // The seq guard makes this a no-op if the turn did progress.
        await releaseRunClaim(id, owner, claim, cp.seq).catch(() => false);
      }
      const retryAfter = inner.headers.get("retry-after");
      const text = await inner.text().catch(() => "");
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const kono = (parsed.kono && typeof parsed.kono === "object" ? parsed.kono : {}) as Record<string, unknown>;
        parsed.kono = { ...kono, resume: resumeInfo };
        return c.json(parsed, inner.status as 200, retryAfter ? { ...JSON_HEADERS, "Retry-After": retryAfter } : JSON_HEADERS);
      } catch {
        return new Response(text, { status: inner.status, headers: JSON_HEADERS });
      }
    }
    const contentType = inner.headers.get("content-type") ?? "";
    if (inner.status !== 200 || !inner.body || !contentType.includes("text/event-stream")) {
      // The continuation did not come back as SSE (degraded JSON, 429,
      // 401…): pass it through untouched rather than faking a stream.
      // On a non-200 the turn never saved progress — release the claim
      // (seq-guarded) so an immediate client retry can re-claim instead
      // of waiting out the 60s live-claim fence.
      if (inner.status !== 200) {
        await releaseRunClaim(id, owner, claim, cp.seq).catch(() => false);
      }
      return new Response(inner.body, { status: inner.status, headers: inner.headers });
    }
    const encoder = new TextEncoder();
    const reader = inner.body.getReader();
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(resumeFrame));
        const pump = (): Promise<void> =>
          reader.read().then(({ done, value }) => {
            if (done) {
              controller.close();
              return;
            }
            controller.enqueue(value);
            return pump();
          }).catch((e) => controller.error(e));
        void pump();
      },
      cancel() {
        reader.cancel().catch(() => {});
      },
    });
    const headers = new Headers(inner.headers);
    headers.set("content-type", "text/event-stream");
    return new Response(streamBody, { status: 200, headers });
  });

  honoApp.post("/v1/chat/runs/:id/patch-decision", async (c) => {
    const id = c.req.param("id");
    const owner = await ownerKey(c);
    const summary = await loadRunSummary(id);
    if (!summary || summary.owner !== owner) {
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    const body = await c.req.json().catch(() => ({})) as { call_id?: unknown; decision?: unknown };
    const callId = typeof body.call_id === "string" ? body.call_id.trim() : "";
    const decision = body.decision === "apply" || body.decision === "reject" ? body.decision : "";
    if (!callId || callId.length > 200 || !decision) {
      return c.json({
        error: { message: "patch-decision requires call_id and decision (apply|reject)", code: "patch_decision_invalid" },
      }, 400, JSON_HEADERS);
    }
    // The decision is what unblocks the held patch in the streaming loop
    // (routes/chat/patch-gate.ts waitPatchDecision polls this KV record).
    // A decision for an already-decided call is overwritten — the latest
    // word wins, and the loop only reads it once.
    await recordPatchDecision(id, callId, decision);
    return c.json({ ok: true, run_id: id, call_id: callId, decision }, 200, JSON_HEADERS);
  });

  honoApp.post("/v1/chat/runs/:id/reconcile", async (c) => {
    const id = c.req.param("id");
    const owner = await ownerKey(c);
    const body = await c.req.json().catch(() => ({})) as { note?: unknown };
    const note = typeof body.note === "string" ? body.note : "";
    if (!note.trim() || note.length > 300) {
      return c.json({
        error: { message: "Reconciliation requires a note (1-300 chars)", code: "reconcile_note_required" },
      }, 400, JSON_HEADERS);
    }
    let reconciled: RunCheckpoint | null;
    try {
      reconciled = await reconcileRunCheckpoint(id, owner, note);
    } catch (e) {
      return c.json({ error: { message: e instanceof Error ? e.message : String(e), code: "reconcile_failed" } }, 400, JSON_HEADERS);
    }
    if (!reconciled) {
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    const summary = await loadRunSummary(id);
    return c.json({ ok: true, run: summary ?? undefined, persistent: checkpointPersistence().persistent }, 200, JSON_HEADERS);
  });
}
