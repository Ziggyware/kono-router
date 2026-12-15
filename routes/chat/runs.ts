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
import { boundedResumeStep, internalResumeCall, resumeFailure, tryAcquireResumeLock } from "./resume-guard.ts";
import { decidePatchProposal, publicPatchProposal } from "./patch-gate.ts";
import { ownerPatchProposals, pendingPatchCards, settleDecidedPatches } from "./patch-resume.ts";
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
  patchResults?: Map<string, { name: string; content: string }>,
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
  const patchInjected = new Map(dangling.filter((p) => patchResults?.has(p.id))
    .map((p) => [p.id, patchResults!.get(p.id)!]));
  const settled = (id: string) => injected.has(id) || patchInjected.has(id);
  const pending: PendingToolCall[] = [
    ...recorded.filter((p) => !settled(p.id)),
    ...dangling.filter((p) => !settled(p.id)),
  ];
  const danglingIds = new Set(
    dangling.filter((p) => !settled(p.id)).map((p) => p.id),
  );
  // Strip dangling tool_calls from assistant messages (checkpoint stays verbatim).
  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    const kept = (m.tool_calls as AnyMessage[]).filter((t) => !danglingIds.has(String(t?.id ?? "")));
    if (kept.length === 0) delete m.tool_calls;
    else m.tool_calls = kept;
  }
  if (injected.size > 0 || patchInjected.size > 0) {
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
        const patch = patchInjected.get(String(t?.id ?? ""));
        if (patch) withResults.push({ role: "tool", tool_call_id: String(t?.id ?? ""), name: patch.name, content: patch.content });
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
      patch_proposals: (await ownerPatchProposals(id, owner)).map(publicPatchProposal),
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
    let releaseLock: (() => void) | null = null;
    try {
    const id = c.req.param("id");
    const owner = await ownerKey(c);
    const body = await c.req.json().catch(() => ({})) as {
      mode?: unknown;
      maxTokens?: unknown;
      max_tokens?: unknown;
      stream?: unknown;
    };
    // Idempotency: one resume execution per run. A duplicate/concurrent
    // resume during the claim window gets 409 + state + Retry-After,
    // never a second execution (the KV claim fence alone races: two
    // resumes can both load "checkpointed" before either saves).
    releaseLock = tryAcquireResumeLock(id);
    if (!releaseLock) {
      return c.json({
        error: { message: "Run is already being resumed", code: "run_resuming", retryable: true, retry_after_sec: 5 },
        run: { runId: id, status: "resuming" },
        hint: "Another resume for this run is in flight; wait, then re-attach or retry.",
      }, 409, { ...JSON_HEADERS, "Retry-After": "5" });
    }
    // Wait-for-human: a live question blocks resume before any claim.
    const summary0 = await boundedResumeStep("load run summary", loadRunSummary(id));
    if (!summary0 || summary0.owner !== owner) {
      releaseLock(); releaseLock = null;
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    let questions = await boundedResumeStep("list questions", listRunQuestions(id));
    if (summary0.status !== "completed") {
      const live = questions.filter((q) => q.status === "pending" && (q.expiresAt === 0 || Date.now() < q.expiresAt));
      if (live.length > 0) {
        releaseLock(); releaseLock = null;
      return c.json({
          error: { message: "Run is waiting for your answer", code: "question_pending" },
          questions: live.map(publicQuestion),
          hint: "Answer via POST /v1/chat/runs/:id/question-answer, then resume.",
        }, 409, JSON_HEADERS);
      }
      for (const q of questions) {
        if (q.status === "pending") await expireQuestion(id, q.callId);
      }
      questions = await boundedResumeStep("list questions", listRunQuestions(id));
    }
    const proposals = await boundedResumeStep("list patch proposals", ownerPatchProposals(id, owner));
    const pendingPatch = summary0.status !== "completed" ? pendingPatchCards(proposals) : [];
    if (pendingPatch.length > 0) {
      releaseLock(); releaseLock = null;
      return c.json({ error: { message: "Run is waiting for your patch decision", code: "patch_pending" },
        patch_proposals: pendingPatch,
        hint: "Decide via patch-decision, then resume. Parked, never auto-rejected." }, 409, JSON_HEADERS);
    }
    const claimed = await boundedResumeStep("claim run", claimRunCheckpoint(id, owner));
    if (claimed === null) {
      releaseLock(); releaseLock = null;
      return c.json({ error: { message: "Run not found", code: "run_not_found" } }, 404, JSON_HEADERS);
    }
    if ("ambiguous" in claimed) {
      releaseLock(); releaseLock = null;
      return c.json({
        error: { message: claimed.reason, code: "run_claimed", retryable: true, retry_after_sec: 15 },
        run: { runId: id, status: "running" },
        hint: "The run is held by a live holder. Wait for it to checkpoint, or reconcile it explicitly via POST /v1/chat/runs/:id/reconcile with a note.",
      }, 409, { ...JSON_HEADERS, "Retry-After": "15" });
    }
    const { checkpoint: cp, claim } = claimed;
    // Claim saved: the 60s live-claim fence now guards duplicates.
    releaseLock(); releaseLock = null;
    if (cp.status === "completed") {
      const summary = await loadRunSummary(id);
      return c.json({
        error: { message: "Run already completed", code: "run_completed" },
        run: summary,
      }, 409, JSON_HEADERS);
    }
    const patchResults = await settleDecidedPatches(c, id, cp.model, proposals);
    const { messages, pending, byteOffset } = buildResumeMessages(
      cp,
      new Map(questions.map((q) => [q.callId, q])),
      patchResults,
    );
    const requestedMax = typeof body.maxTokens === "number"
      ? body.maxTokens
      : typeof body.max_tokens === "number"
      ? body.max_tokens
      : undefined;
    const stream = body.mode === "buffered" || body.stream === false ? false : true;
    // Turn options ride the resume POST (checkpoint stores none).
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
    // Transient inner status: retry once on the auto lane, same claim.
    if ([429, 502, 503, 504].includes(inner.status)) {
      await inner.body?.cancel().catch(() => {});
      const retry = await internalResumeCall(c, id, claim, cp.toolRound, { ...completionBody, model: DEFAULT_MODEL_ID }).catch(() => null);
      if (retry) inner = retry;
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
      // 401…): pass JSON through, but never a bare/HTML body — the
      // On a non-200 the turn never saved progress — release the claim
      // (seq-guarded) so an immediate client retry can re-claim instead
      // of waiting out the 60s live-claim fence.
      if (inner.status !== 200) {
        await releaseRunClaim(id, owner, claim, cp.seq).catch(() => false);
      }
      const text = await inner.text().catch(() => "");
      // A 429 from the continuation always carries Retry-After + reason
      // JSON to the client — never bare, never HTML.
      const innerRetryAfter = inner.headers.get("retry-after") ??
        (inner.status === 429 ? "30" : null);
      const passHeaders = innerRetryAfter
        ? { ...JSON_HEADERS, "Retry-After": innerRetryAfter }
        : JSON_HEADERS;
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const err = parsed.error as Record<string, unknown> | undefined;
        if (inner.status === 200 || (err && typeof err.message === "string" && err.message)) {
          if (inner.status === 429 && err) {
            err.code = typeof err.code === "string" ? err.code : "rate_limited";
            err.retryable = true;
            err.retry_after_sec = Number(innerRetryAfter) || 30;
          }
          return c.json(parsed, inner.status as 200, passHeaders);
        }
        throw new Error("no error message");
      } catch {
        const snippet = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
        return c.json(
          { error: { message: snippet || `Resume continuation failed (HTTP ${inner.status})`, code: inner.status === 429 ? "rate_limited" : "resume_continuation_failed", retryable: inner.status === 429 || inner.status >= 500, ...(inner.status === 429 ? { retry_after_sec: Number(innerRetryAfter) || 30 } : {}) } },
          inner.status as 502,
          passHeaders,
        );
      }
    }
    const encoder = new TextEncoder();
    const reader = inner.body.getReader();
    // Pull-based: a slow client must not let the inner stream buffer
    // unboundedly in memory (the old pump enqueued as fast as it read).
    let sentResumeFrame = false;
    const streamBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (!sentResumeFrame) {
            sentResumeFrame = true;
            controller.enqueue(encoder.encode(resumeFrame));
            return;
          }
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (e) {
          controller.error(e);
        }
      },
      cancel() {
        reader.cancel().catch(() => {});
      },
    });
    const headers = new Headers(inner.headers);
    headers.set("content-type", "text/event-stream");
    return new Response(streamBody, { status: 200, headers });
    } catch (err) {
      releaseLock?.();
      return resumeFailure(c, err);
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
    await decidePatchProposal(id, callId, decision);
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
