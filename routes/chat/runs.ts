/**
 * routes/chat/runs.ts — run resume / re-attach endpoints.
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
import { degradedCompletion, degradedSse } from "../chat-dispatch.ts";
import { SSE_HEADERS } from "../../state.ts";
import { ownerKey } from "../protocols/shared.ts";
import { parseStructuredToolCall } from "../../tool-plane/call-parser.ts";

const JSON_HEADERS = { "Content-Type": "application/json" };

/** Bounded pre-stream step: internal retries ride out slow-KV weather
 *  instead of surfacing 502/503 to the client. Resolved null never retries. */
const RESUME_STEP_TIMEOUT_MS = 10_000;
async function boundedResumeStep<T>(label: string, op: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        op(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`resume step "${label}" timed out after ${RESUME_STEP_TIMEOUT_MS}ms (checkpoint store slow or unreachable)`)),
            RESUME_STEP_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/** Terminal resume failure as degraded 200 (SSE/JSON by mode): the client
 *  never sees a bare 429/502/503 from resume; Retry re-claims the run. */
// deno-lint-ignore no-explicit-any
function degradedResume(c: any, id: string, stream: boolean, err: unknown, model?: string): Response {
  const message = err instanceof Error ? err.message : String(err);
  return degradedCompletion(c, {
    id: `chatcmpl-${id || "resume"}`,
    created: Math.floor(Date.now() / 1000),
    requestedModel: model ?? DEFAULT_MODEL_ID,
    attempts: 0,
    endpoints: 0,
    lastErr: message,
    stream,
    traceId: "",
  }, {});
}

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

/** Messages for a resumed turn: executed history verbatim; dangling calls
 *  stripped + recorded pending; resolved ask_user outcomes injected;
 *  salvaged streamedText plus a continue nudge. See header contract. */
export function buildResumeMessages(
  cp: RunCheckpoint,
  resolvedQuestions?: Map<string, QuestionRecord>,
): ResumeMessages {
  const { messages: verbatim, pending: recorded } = resumeMessages(cp);
  const messages = verbatim as AnyMessage[];
  const dangling = danglingCalls(messages);
    // Resolved dangling ask_user outcomes inject exactly once (below).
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

/** Resume request upstream: buildResumeMessages plus max_tokens via the
 *  single sampling policy (budget only when caller sent none). */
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

/** Internal continuation call: identity headers forwarded, caller IP
 *  pinned, depth bumped, plus run id/claim/tool-round seed. */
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
  headers["x-kono-resumed-tool-round"] = String(Math.max(0, Math.floor(toolRound)));
  return await honoApp.request("/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: c.req.raw.signal,
  });
}

/**
 * The caller's own run manifests, newest first. Scans the whole checkpoint
 * prefix (no owner in the key, so no page can be skipped), then sorts.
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
 * Collapse identical resumable payloads, newest first wins (retry pileups
 * during an outage checkpointed byte-identical runs). Only
 * checkpointed/running runs dedupe; unreadable payloads keep their entry.
 */
async function dedupeResumableManifests(manifests: Manifest[]): Promise<Manifest[]> {
  const seen = new Set<string>();
  const out: Manifest[] = [];
  for (const m of manifests) {
    if (m.status !== "checkpointed" && m.status !== "running") { out.push(m); continue; }
    const cp = await loadRunCheckpoint(m.runId).catch(() => null);
    if (!cp) { out.push(m); continue; }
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
  honoApp.get("/v1/chat/runs", async (c) => {
    const owner = await ownerKey(c);
    const limit = Math.min(50, Math.max(1, Math.floor(Number(c.req.query("limit")) || 20)));
    const statusFilter = (c.req.query("status") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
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
    let wantStream = true;
    let resumeId = "";
    let resumeModel: string | undefined;
    try {
    const id = c.req.param("id");
    resumeId = id;
    const owner = await ownerKey(c);
    const body = await c.req.json().catch(() => ({})) as {
      mode?: unknown;
      maxTokens?: unknown;
      max_tokens?: unknown;
      stream?: unknown;
    };
    // Wait-for-human: a live question blocks resume before any claim.
    const summary0 = await boundedResumeStep("load run summary", () => loadRunSummary(id));
    if (!summary0 || summary0.owner !== owner) {
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    let questions = await boundedResumeStep("list questions", () => listRunQuestions(id));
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
      questions = await boundedResumeStep("list questions", () => listRunQuestions(id));
    }
    const claimed = await boundedResumeStep("claim run", () => claimRunCheckpoint(id, owner));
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
    wantStream = stream;
    const carried: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (k.startsWith("kono_") || k === "tools" || k === "reasoning_effort" || k === "temperature") carried[k] = v;
    }
    const completionBody = {
      ...carried,
      model: cp.model ?? DEFAULT_MODEL_ID,
      messages,
      stream,
      max_tokens: resolveMaxTokens(requestedMax, turnOutputBudget()),
    };
    resumeModel = completionBody.model;
    // Inner failover: transient statuses/throws retry another lane, same claim.
    let inner: Response | null = null;
    let innerErr: unknown = null;
    const laneModels = [...new Set([completionBody.model, DEFAULT_MODEL_ID])];
    for (let lane = 0; lane < 3 && laneModels.length; lane++) {
      const laneModel = laneModels[Math.min(lane, laneModels.length - 1)];
      try {
        inner = await internalResumeCall(c, id, claim, cp.toolRound, { ...completionBody, model: laneModel });
      } catch (e) {
        innerErr = e;
        inner = null;
      }
      if (inner && ![429, 502, 503, 504].includes(inner.status)) break;
      if (inner) await inner.body?.cancel().catch(() => {});
      if (lane < 2) await new Promise((r) => setTimeout(r, 500 * (lane + 1)));
    }
    if (!inner) {
      await releaseRunClaim(id, owner, claim, cp.seq).catch(() => false);
      return degradedResume(c, id, stream, innerErr ?? new Error("Resume continuation failed before generation started"), resumeModel);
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
      if (inner.status !== 200) {
        await releaseRunClaim(id, owner, claim, cp.seq).catch(() => false);
        const errText = await inner.text().catch(() => "");
        const snippet = errText.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
        return degradedResume(c, id, false, new Error(snippet || `Resume continuation failed (HTTP ${inner.status})`), resumeModel);
      }
      const text = await inner.text().catch(() => "");
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const kono = (parsed.kono && typeof parsed.kono === "object" ? parsed.kono : {}) as Record<string, unknown>;
        parsed.kono = { ...kono, resume: resumeInfo };
        return c.json(parsed, inner.status as 200, JSON_HEADERS);
      } catch {
        return degradedResume(c, id, false, new Error("Resume continuation returned no JSON body"), resumeModel);
      }
    }
    const contentType = inner.headers.get("content-type") ?? "";
    if (inner.status !== 200 || !inner.body || !contentType.includes("text/event-stream")) {
      // Not SSE: exhausted transient → degraded 200; 200 JSON passes through.
      if (inner.status !== 200) {
        await releaseRunClaim(id, owner, claim, cp.seq).catch(() => false);
        const errText = await inner.text().catch(() => "");
        const snippet = errText.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
        const body = resumeFrame + degradedSse({
          id: `chatcmpl-${id}`,
          created,
          requestedModel: resumeModel ?? DEFAULT_MODEL_ID,
          attempts: 0,
          endpoints: 0,
          lastErr: snippet || `Resume continuation failed (HTTP ${inner.status})`,
          stream: true,
          traceId: "",
        });
        return new Response(body, { status: 200, headers: { ...SSE_HEADERS } });
      }
      const text = await inner.text().catch(() => "");
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const err = parsed.error as Record<string, unknown> | undefined;
        if (err && typeof err.message === "string" && err.message) {
          return c.json(parsed, inner.status as 200, JSON_HEADERS);
        }
        throw new Error("no error message");
      } catch {
        return degradedResume(c, id, true, new Error("Resume continuation returned no SSE/JSON body"), resumeModel);
      }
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
    } catch (err) {
      return degradedResume(c, resumeId, wantStream, err, resumeModel);
    }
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
