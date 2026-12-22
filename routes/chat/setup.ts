import { specificEndpoints } from "../../engine/specific-endpoints.ts";
import { preferredDispatch } from "./specific.ts";
import { preflightSpecialistMs } from "../../engine/deadline.ts";
import { optionalPreflight } from "./lifetime.ts";
/** Normalize chat requests, prepare routing context/budgets, and configure dispatch. */
import { DEFAULT_MODEL_ID, DEFAULT_TEMPERATURE } from "../../constants.ts";
import { isAdminContext, normalizeMessages, toolCaps } from "../../engine/dispatch.ts";
import { contextualPosterior } from "../../engine/learning.ts";
import { PROVIDERS, activeProviderList, allSweepCandidates, getRankedCandidates } from "../../engine/providers.ts";
import { withRequestPolicy } from "../../engine/request-policy.ts";
import { clampTemperature } from "../../engine/sampling.ts";
import { maxStallContinuations, wantsArtifactRequest } from "../../engine/stall.ts";
import { artifactOutputTokens } from "../../engine/sampling.ts";
import { shouldRequireInitialTool } from "../../engine/dispatch/reasoning.ts";
import { compressHistoryInPlace, estimateHistoryTokens } from "../../engine/history-compress.ts";
import { thinkRoute } from "../../engine/router-think.ts";
import { hydrateForgedTools, hydrateLearning, learningKappa } from "../../hydrate.ts";
import { DEFAULT_STRATEGY_ARMS, PROMPT_VARIANTS, armsForClass, chooseThompson, classifyTask, decideCompute, effectivePosterior, emptyCell, rankLessons } from "../../learning.ts";
import type { BanditCandidate } from "../../learning.ts";
import { clamp as clampNum } from "../../math.ts";
import { ARM_CELLS, L1_CACHE, LESSONS, kv } from "../../state.ts";
import { workspaceBrief, workspaceSigFor } from "../../toolbox/project.ts";
import { buildGate } from "../../toolbox/testing.ts";
import type { GateVerdict } from "../../toolbox/testing.ts";
import { autoToolsForClass, mergeToolDeclarations, resolveAutoToolNames, toToolSpecs, toolPreamble } from "../../tools.ts";
import type { Json, RankOptions, RoutingMode, ScoredCandidate } from "../../types.ts";
import { armCellKey, classifyPromptIntent, errText, extractMessageText, logErr, maxToolRounds, toolNamespace, toolPlaneEnabled } from "../../util.ts";
import { createChatDispatch } from "./dispatch.ts";
import { armGlobalPosterior, loadStrategyArms } from "../chat-learning.ts";
import type { LearnCtx } from "../chat-learning.ts";
import type { Context } from "hono";
import type { Span } from "../../trace.ts";
import { ChatRequestError, type ChatRequestState } from "./state.ts";
import { clientToolNamesFrom } from "./tool-names.ts";
import { userTextContext } from "./request-text.ts";
import { buildCompletionOptions } from "./sampling.ts";
import { acceptanceChecks, hasVerifierFor, turnLogLine } from "./turn-meta.ts";
import { retrieveWorkspaceRagContext } from "../../toolbox/context-rag.ts";
import { DelegationError, inspectDelegation } from "../../engine/mesh/delegation.ts";
import { reorderRankedCandidates } from "./setup-ranking.ts";
import { keyAccessProviderIds } from "../../engine/key-pool.ts";

import { onnxLocalOnly } from "../../engine/onnx-config.ts";
export async function prepareChatSetup(c: Context, root: Span, state: ChatRequestState) {
  const { tried } = state;
  const specificPolicy = specificEndpoints.capture();
  const master = state.lifetime.master;
  // Scoped delegation (Packet 2): a request bearing a delegation token is
  // validated here (MAC + KV row) and its stored scope drives the rest of
  // setup — depth, the declared tool set, and the tenant namespace. The /v1
  // gate already 401s a bad token for this route; this is the authoritative
  // scope build, and it throws for a token revoked between gate and setup
  // so no model or tool work runs under it. The validated row is stashed on
  // the request for the sync toolCaps calls in the agent loop.
  const delegation = await state.lifetime.wait(() => inspectDelegation(c));
  if (delegation.status === "invalid") throw new DelegationError(delegation.reason);
  const delegationRow = delegation.status === "valid" ? delegation.row : null;
  const headerDepth = Number(c.req.header("x-kono-depth") ?? c.req.header("x-nokey-depth") ?? 0) || 0;
  // Depth comes from the token, never from the header alone: a delegated
  // request is depth 1 even when x-kono-depth claims 0.
  const effectiveDepth = delegationRow?.depth ?? headerDepth;
const rawBody: unknown = await state.lifetime.wait(async () => (c.req.json().catch(() => null)));
if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
  throw new ChatRequestError("Request body must be a JSON object with a messages array.");
}
const body = rawBody as Json;
if (!Array.isArray(body.messages) && typeof body.prompt !== "string") {
  throw new ChatRequestError("Request must carry a messages array (or a prompt string).");
}
if (Array.isArray(body.messages) && body.messages.length === 0 && !(typeof body.prompt === "string" && body.prompt.trim())) {
  throw new ChatRequestError("messages must contain at least one usable message.");
}
if (Array.isArray(body.messages) && body.messages.length > 0 &&
    !body.messages.some((m) => m && typeof m === "object" && typeof (m as Json).role === "string")) {
  throw new ChatRequestError("messages must contain at least one message with a role.");
}
if (Array.isArray(body.messages) && body.messages.length > 2000) {
  throw new ChatRequestError("messages exceeds the 2000-message limit; start a new conversation or trim history.");
}
if (body.model !== undefined && (typeof body.model !== "string" || body.model.length > 200)) {
  throw new ChatRequestError("model must be a string of at most 200 characters.");
}
for (const k of ["tools", "rounds", "builder", "gate", "gate_rounds", "runner", "tests", "preamble", "continue", "continue_rounds", "modes"]) {
      const legacy = `nokey_${k}`;
      if (body[`kono_${k}`] === undefined && body[legacy] !== undefined) body[`kono_${k}`] = body[legacy];
    }
root.io("request", body);
const messages = normalizeMessages(body.messages, body.prompt);
// Hand the transcript to the catch path in routes/chat.ts so the ONNX local
// fallback can answer without re-parsing the (already-consumed) request body.
// The array is mutated in place (unshift/splice), so this reference stays current.
state.preparedMessages = messages;
if (!messages.length) throw new ChatRequestError("messages must contain at least one usable message.");
state.reqModel = String(body.model || DEFAULT_MODEL_ID);
const reqModelLower = state.reqModel.toLowerCase();
state.wantsStream = Boolean(body.stream);
// Explicit lanes can be budgeted before any asynchronous hydration. Auto mode
// retains the provisional cap until inference below; elapsed time is never reset.
if (!reqModelLower.includes("auto")) state.lifetime.selectMode(reqModelLower.includes("fast") ? "fast" : reqModelLower.includes("code") ? "code" : /reason|think/.test(reqModelLower) ? "reasoning" : "smart");
const modes = (Array.isArray(body.kono_modes) ? body.kono_modes : []).filter((m): m is string => typeof m === "string");
// Packet C: the active code-index feature for this turn, as detected by the
// client from the files in play. It is a label for logging only — the
// effective modes already arrived in kono_modes, and the declared-set
// enforcement below applies to those modes, so a read-only component turn
// is enforced exactly like a read-only global turn. Capped and trimmed;
// anything unparseable reads as "" (no component).
const component = typeof body.kono_component === "string" ? body.kono_component.trim().slice(0, 80) : "";
const clientTools = Array.isArray(body.tools) ? (body.tools as unknown[]) : [];
const builder = body.kono_builder === true;
let autoRequest = body.tools === "auto" || body.tools === true
      ? "auto"
      : body.kono_tools ?? c.req.header("x-kono-tools") ?? c.req.header("x-nokey-tools") ?? undefined;
if (builder && autoRequest === undefined && clientTools.length === 0) autoRequest = "auto";
if (toolPlaneEnabled()) await state.lifetime.wait(async () => (hydrateForgedTools().catch(logErr)));
// The tenant namespace drives tool declaration: a delegated request
// declares in its token's namespace, anything else in the session's.
const tenant = delegationRow?.namespace ?? toolNamespace(c);
let autoTools = toolPlaneEnabled() ? resolveAutoToolNames(autoRequest, tenant)?.filter((n) => !(n === "agent_team" || n === "agent_workflow") || !(effectiveDepth >= 1)) ?? null : null;
// A delegated request may only declare tools in its token row's role list:
// a replayed token asking for `tools: "auto"` (or naming tools outright)
// cannot widen the scope the mint granted.
if (autoTools && delegationRow) autoTools = autoTools.filter((n) => delegationRow.roleToolList.includes(n));
if (autoTools && !builder && (autoRequest === "auto" || autoRequest === true || autoRequest === "*")) {
      const earlyCtx = classifyTask({
        messages,
        hasTools: true,
        toolChoice: body.tool_choice,
        responseFormat: body.response_format,
        reasoningEffort: typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined,
      });
      autoTools = autoToolsForClass(earlyCtx.taskClass, autoTools, tenant);
    }
const declaredTools = autoTools ? mergeToolDeclarations(clientTools, { names: autoTools, namespace: tenant }) : clientTools;
if (autoTools && isAdminContext(c)) {
      if (!autoTools.includes("retire_tool")) autoTools.push("retire_tool");
      declaredTools.push(...(toToolSpecs({ names: ["retire_tool"], includeAdmin: true, namespace: tenant }) as Json[]));
    }
// Wait-for-human opt-in (kono_ask_user): declare ask_user (not in the
// auto set) so the model can call it in full-auto mode; read-only
// kono_tools lists already carry it. Delegated scope still bounds it.
if (autoTools && body.kono_ask_user === true && !autoTools.includes("ask_user") &&
    (!delegationRow || delegationRow.roleToolList.includes("ask_user"))) {
  autoTools.push("ask_user");
  declaredTools.push(...(toToolSpecs({ names: ["ask_user"], namespace: tenant }) as Json[]));
}
const hasTools = declaredTools.length > 0;
const clientToolNames = clientToolNamesFrom(clientTools);
const roundsRequest = builder && typeof body.kono_rounds !== "number" ? 24 : body.kono_rounds;
let agentRounds = autoTools ? maxToolRounds(roundsRequest) : 0;
const taskCtx = classifyTask({
      messages,
      hasTools,
      toolChoice: body.tool_choice,
      responseFormat: body.response_format,
      reasoningEffort: typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined,
    });
const { latest: originalUserText, corpus: userCorpus } = userTextContext(messages);
const stallArtifact = wantsArtifactRequest(originalUserText) || wantsArtifactRequest(userCorpus);
const stallMax = body.kono_continue === false ? 0 : maxStallContinuations(body.kono_continue_rounds);
const artifactFloor = artifactOutputTokens();
const artifactBudget = artifactFloor > 0 &&
        stallArtifact &&
        typeof body.max_tokens !== "number" &&
        typeof body.max_completion_tokens !== "number"
      ? artifactFloor
      : undefined;
const testChecks = acceptanceChecks(body.kono_tests);
const hasVerifier = hasVerifierFor(taskCtx.taskClass, body.kono_tests);
await state.lifetime.wait(async () => (hydrateLearning().catch(logErr)));
const armDefs = await state.lifetime.wait(async () => (loadStrategyArms().catch(() => DEFAULT_STRATEGY_ARMS)));
const armCands: BanditCandidate[] = armsForClass(armDefs, taskCtx.taskClass, hasVerifier).map((a) => {
      const cell = ARM_CELLS.get(armCellKey(a.id, taskCtx.taskClass)) ?? emptyCell();
      const eff = effectivePosterior(cell, armGlobalPosterior(a.id), learningKappa());
      return { id: a.id, alpha: eff.alpha, beta: eff.beta, pulls: cell.pulls };
    });
const baselineArm = armDefs.find((a) => a.id === "baseline") ?? DEFAULT_STRATEGY_ARMS[0];
const armChoice = builder ? null : chooseThompson(armCands, Math.random, { epsilon: 0.05, resamples: 120 });
const arm = builder ? baselineArm : (armDefs.find((a) => a.id === armChoice?.id) ?? DEFAULT_STRATEGY_ARMS[0]);
const planeActive = Boolean(autoTools && agentRounds > 0);
const effArm = builder ? baselineArm : (planeActive ? arm : baselineArm);
const variantText = !builder && planeActive ? PROMPT_VARIANTS[effArm.promptVariant] : null;
if (variantText) messages.unshift({ role: "system", content: variantText });
const injectedLessons = planeActive ? rankLessons([...LESSONS.values()], taskCtx.taskClass, 2, Math.random) : [];
if (injectedLessons.length > 0) {
      messages.unshift({
        role: "system",
        content: "Lessons learned from verified failures on similar tasks:\n" +
          injectedLessons.map((l) => `- ${l.correction}`).join("\n"),
      });
    }
// Acceptance checks (Packet B): the checks are the turn's criteria, so the
// model must see them to write tests for them — and the build gate then
// requires those tests to pass. The gate itself cannot verify NAMED checks
// (it only knows the workspace's test reports), so the checks ride the
// prompt + the hasVerifier escalation, never a gate parameter. Do not
// present the textarea as per-check verification: the enforced part is
// "tests exist and pass", the per-check coverage is model-mediated.
if (testChecks.length > 0) {
      messages.unshift({
        role: "system",
        content: `[Acceptance checks for this turn]\n${testChecks.map((c) => `- ${c}`).join("\n")}\nWrite tests covering each check and run them; the build gate requires the tests to pass before answering.`,
      });
    }
const learnCtx: LearnCtx = {
      traceId: root.traceId,
      taskCtx,
      arm: effArm,
      armPropensity: planeActive ? (armChoice?.propensity ?? 1) : 1,
      tenant,
      lessons: injectedLessons,
      hasVerifier,
      planeActive,
      compute: { mode: "single", n: 1, variance: 0, reason: "not yet decided" },
    };
const toolAware = hasTools || state.reqModel.toLowerCase().includes("tools");
if (autoTools && agentRounds > 0 && body.kono_preamble !== false) {
      // The session's workspace, so the model knows what project exists, what
      // the preview runs and what is broken, before deciding how to answer.
      const brief = autoTools.includes("fs_read")
        ? await optionalPreflight(state.lifetime, 1200, () => workspaceBrief({ kv, namespace: toolNamespace(c) }).catch(() => null))
        : null;
      if (brief) messages.unshift({ role: "system", content: brief });
      // Local RAG retrieval: source code, file structure, tool calls, chat context.
      const ragEnabled = body.kono_rag !== false;
      if (ragEnabled) {
        const ragQuery = originalUserText.slice(0, 600).trim();
        if (ragQuery) {
          try {
            const rag = await optionalPreflight(state.lifetime, 1800, (signal) => retrieveWorkspaceRagContext({
                signal,
                now: Date.now(),
                deadlineMs: Date.now() + preflightSpecialistMs(),
                locals: {},
                caps: { kv, namespace: toolNamespace(c) },
              } as any, {
                query: ragQuery,
                // Bounded on purpose: this block rides EVERY tool round of
                // the turn, so it is serialized into the prompt repeatedly.
                k: 8,
                budgetChars: 8000,
                includeStructure: true,
                chat: messages.slice(-12).map((m: any) => ({ role: m.role, name: m.name, content: typeof m.content === "string" ? m.content.slice(0, 700) : "" })),
              }));
            if (rag && Array.isArray((rag as any).hits) && (rag as any).hits.length) {
              const hits = (rag as any).hits as Array<any>;
              const ctxBlock = [
                `[Local RAG context — workspace ${String((rag as any).workspace_sig || "").slice(0, 12)} · ${Number((rag as any).files_indexed || 0)} files indexed · ${Number((rag as any).indexed_chunks || 0)} chunks · query=${JSON.stringify(ragQuery.slice(0, 120))}]`,
                ...hits.slice(0, 8).map((h, i) => `[${i + 1}] ${String(h.source ?? "")} (${String(h.kind ?? "")}, score ${String(h.score ?? "")})\n${String(h.text ?? "").slice(0, 2000)}`),
                "Use this retrieved context when relevant. For precise edits, still read the exact file/symbol before changing it.",
              ].join("\n\n");
              messages.unshift({ role: "system", content: ctxBlock });
              root.event("rag_context", { hits: hits.length, files: Number((rag as any).files_indexed || 0), chunks: Number((rag as any).indexed_chunks || 0), ms: Number((rag as any).took_ms || 0) });
            }
          } catch { master.signal.throwIfAborted(); /* best-effort RAG */ }
        }
      }
      messages.unshift({ role: "system", content: toolPreamble(autoTools) });
    }
// A request queued while the previous reply ran was already made a task
// on the board (ui/chat-queue-tasks.js) and activated at dispatch. Tell
// the agent which task this is so it advances/settles that task instead
// of creating a duplicate. Id is shape-validated; anything else is ignored.
const queuedTaskId = typeof body.kono_queued_task_id === "string" &&
    /^[a-z0-9]{6,20}$/i.test(body.kono_queued_task_id.trim())
  ? body.kono_queued_task_id.trim()
  : "";
const queuedTaskIds = (Array.isArray(body.kono_queued_task_ids) ? body.kono_queued_task_ids : [])
  .filter((x): x is string => typeof x === "string" && /^[a-z0-9]{6,20}$/i.test(x.trim()))
  .map((x) => x.trim()).slice(0, 12);
if (queuedTaskId || queuedTaskIds.length) {
  const ids = queuedTaskIds.length ? queuedTaskIds : [queuedTaskId];
  messages.unshift({
    role: "system",
    content: `[Queued request] This request waited in the follow-up queue while earlier work ran and is already tracked as ${ids.length === 1 ? "task" : "tasks"} ${ids.join(", ")} (first active, rest pending, in order). Do not create duplicate tasks or sub-tasks for it: advance the tracked tasks with the task tool as you work (activate the next when the previous settles) and mark each done (with verification evidence) or blocked (with the genuine blocker) before answering. A cancelled task is terminal — never work on it.`,
  });
}
// Proper tasks per request: the client decomposed this request into
// ordered, assigned tasks. Create exactly these on the board first
// (unless this is a pure question, in which case none were sent),
// then advance/settle each as you work.
const requestTasks = (Array.isArray(body.kono_request_tasks) ? body.kono_request_tasks : [])
  .filter((x): x is Json => !!x && typeof x === "object" && typeof (x as Json).title === "string")
  .slice(0, 12)
  .map((x) => ({
    title: String(x.title).slice(0, 160),
    assignee: typeof x.assignee === "string" ? x.assignee.slice(0, 40) : "lead",
    acceptance: Array.isArray(x.acceptance) ? x.acceptance.filter((a): a is string => typeof a === "string").slice(0, 3) : [],
  }));
if (requestTasks.length && !queuedTaskId && !queuedTaskIds.length) {
  messages.unshift({
    role: "system",
    content: `[Request tasks] This request decomposes into ${requestTasks.length} task${requestTasks.length === 1 ? "" : "s"}, in order: ${requestTasks.map((t, i) => `${i + 1}. "${t.title}" (@${t.assignee})`).join(" ")} Create each ONCE with the task tool as a plain task {op:\"add\", title, assignee} (status active for the first, pending for the rest; pass any acceptance criteria through as acceptance) — do NOT use kind:\"feature\" or add sub-tasks for routine work, and do not invent extra tasks for the same work. Advance one at a time (update to active, then done with specific evidence: test run results, file and function names, expected values) and mark blocked (with the genuine blocker) before answering. If a task turns out unnecessary, cancel it with a note instead of leaving it pending.`,
  });
}
messages.splice(0, messages.length, ...withRequestPolicy(messages));
const { hasVisionPayload } = extractMessageText(messages);
try {
      if (specificPolicy.specific_endpoint) state.endpointsAvailable = specificPolicy.endpoints.length;
      else state.endpointsAvailable = (await state.lifetime.wait(async () => (activeProviderList()))).length;
    } catch {
      state.endpointsAvailable = PROVIDERS.filter((p) => p.isConfigured()).length;
    }
const completionOptions = buildCompletionOptions(body, artifactBudget, hasTools, declaredTools);
const workspaceToolRequired = shouldRequireInitialTool(planeActive, stallArtifact, clientToolNames, body.tool_choice);
if (workspaceToolRequired) completionOptions.tool_choice = "required";
// NOTE: unspecified reasoning_effort is deliberately NOT defaulted here.
// Forcing "low" for workspace artifact requests (the old behaviour)
// silently cut reasoning on exactly the multi-step code-generation
// turns that need it most. Explicit caller effort is preserved;
// otherwise the provider's own default applies.
if (!builder && completionOptions.temperature === undefined && learnCtx.arm.temperatureDelta !== 0) {
      completionOptions.temperature = Number(
        clampTemperature((completionOptions.temperature ?? DEFAULT_TEMPERATURE) + learnCtx.arm.temperatureDelta).toFixed(2),
      );
    }
let mode: RoutingMode = reqModelLower.includes("auto")
      ? classifyPromptIntent(messages, hasTools, completionOptions.reasoning_effort)
      : reqModelLower.includes("fast")
      ? "fast"
      : reqModelLower.includes("code")
      ? "code"
      : reqModelLower.includes("reason") || reqModelLower.includes("think")
      ? "reasoning"
      : "smart";
// Adaptive thinking (engine/router-think.ts): deliberate on difficulty
// before ranking. Escalate effort only for hard, non-workspace turns the
// caller left at provider default (never below default, never on artifact
// or builder turns), and lift an auto "fast" lane when structure — tool
// plane, gate, verifier, acceptance checks, long context — says the turn
// is heavier than its surface reading. The decision rides a router_think
// trace event with its signals and rationale.
const gateOffHint = body.kono_gate === false || body.kono_gate === 0 || body.kono_gate === "off" || body.kono_gate === "none" || body.kono_gate === "0";
const think = thinkRoute({
  taskCtx,
  mode,
  autoLane: reqModelLower.includes("auto"),
  planeActive,
  builder,
  stallArtifact,
  hasVerifier,
  testChecks: testChecks.length,
  gateOn: planeActive && (builder || !gateOffHint) && Boolean(autoTools?.includes("fs_write")),
  agentRounds,
  historyTokens: estimateHistoryTokens(messages),
  historyMessages: messages.length,
  callerEffort: completionOptions.reasoning_effort,
});
if (think.modeNudge) mode = "smart";
if (think.escalateEffort && completionOptions.reasoning_effort === undefined) {
  completionOptions.reasoning_effort = think.escalateEffort;
}
state.lifetime.selectMode(mode);
root.event("router_think", {
  complexity: think.complexity,
  tier: think.tier,
  effort: completionOptions.reasoning_effort ?? "provider-default",
  mode_nudge: think.modeNudge,
  mode,
  rationale: think.rationale.slice(0, 300),
});
state.routing = { phase: "ranking", mode };
root.set({
      "model.requested": state.reqModel,
      mode,
      builder,
      stream: state.wantsStream,
      messages: messages.length,
      tools: declaredTools.length,
      auto_tools: autoTools?.length ?? 0,
      agent_rounds: agentRounds,
      workspace_tool_required: workspaceToolRequired,
      parallel_tool_calls: completionOptions.parallel_tool_calls,
      vision: hasVisionPayload,
      endpoints: state.endpointsAvailable,
      task_class: taskCtx.taskClass,
      strategy_arm: learnCtx.arm.id,
      arm_propensity: learnCtx.armPropensity,
      lessons_injected: injectedLessons.length,
    });
const safeRanked = async (m: RoutingMode, o: RankOptions = {}): Promise<ScoredCandidate[]> => {
      try {
        // Builder profile: deterministic scoring (Wilson/posterior lower
        // bounds, no Thompson draw, no UCB bonus, no Gumbel noise).
        return await state.lifetime.wait(async () => (getRankedCandidates(m, builder, false, { ...o, toolAware })));
      } catch (err) {
        console.error(`[rank] ${m} ranking failed:`, err);
        return [];
      }
    };
const rankSpan = root.child("rank", { mode });
// "Only use ONNX" (Settings → Local fallback model): never touch a
// provider. Zero candidates makes dispatch fail immediately and the
// local-fallback responder answers, reusing the exhaustion machinery.
const localOnly = onnxLocalOnly();
if (localOnly) root.event("onnx_only", { mode });
let ranked = localOnly || specificPolicy.specific_endpoint ? [] : await state.lifetime.wait(async () => (safeRanked(mode, builder
      ? { taskClass: taskCtx.taskClass, tenant, verifiedOnly: true }
      : { taskClass: taskCtx.taskClass, tenant })));
if (!localOnly && !specificPolicy.specific_endpoint && ranked.length === 0 && hasVisionPayload) ranked = await state.lifetime.wait(async () => (getRankedCandidates(mode, builder, hasVisionPayload, { toolAware }).catch(() => [])));
if (!localOnly && !specificPolicy.specific_endpoint && ranked.length === 0) ranked = await state.lifetime.wait(async () => (safeRanked(mode, { unrestricted: true })));
if (!localOnly && !specificPolicy.specific_endpoint && ranked.length === 0) ranked = await state.lifetime.wait(async () => (allSweepCandidates(mode).catch(() => [])));
const reordered = reorderRankedCandidates(ranked, reqModelLower, keyAccessProviderIds());
ranked = reordered.ranked;
const nearMatches = reordered.nearMatches;
rankSpan.end("ok", { candidates: ranked.length, near_matches: nearMatches, head: ranked[0]?.tupleId });
{
      const headRec = ranked[0] ? L1_CACHE.get(ranked[0].tupleId) : undefined;
      const headPost = headRec
        ? contextualPosterior(headRec, taskCtx.taskClass, tenant, Date.now())
        : { alpha: 2, beta: 1 };
      learnCtx.compute = decideCompute({
        taskClass: taskCtx.taskClass,
        alpha: headPost.alpha,
        beta: headPost.beta,
        hasVerifier,
        armCompute: learnCtx.arm.compute,
        stream: state.wantsStream,
      });
      root.set({ compute_mode: learnCtx.compute.mode, compute_reason: learnCtx.compute.reason });
    }
state.streamDescriptor = taskCtx.taskClass;
// Context budget (engine/history-compress.ts): an over-budget transcript
// is compressed in place — importance-selected older turns collapse into
// a rolling digest while system prompts, the first user turn, tool-call
// pairs and the newest turns stay verbatim. Under budget this is a no-op,
// so ordinary chats send exactly what they always sent.
const historyStats = compressHistoryInPlace(messages);
if (historyStats.changed) root.event("history_compress", historyStats);
const existingDispatch = createChatDispatch({ mode, ranked, safeRanked, builder, messages, completionOptions, master, tried, root, state });
const dispatch = preferredDispatch(specificPolicy, existingDispatch, mode, messages, completionOptions, master.signal, tried, (phase, data) => root.event(phase, data));
const meta = (cand: ScoredCandidate) => ({
      degraded: false,
      requested_model: state.reqModel,
      endpoints_available: state.endpointsAvailable,
      attempts: tried.size,
      routing_kernel: "asck-v1",
      tuple_id: cand.tupleId,
      trace_id: root.traceId,
    });
const gateSetting = body.kono_gate;
const gateOff = gateSetting === false || gateSetting === 0 || gateSetting === "off" || gateSetting === "none" || gateSetting === "0";
const gateMax = planeActive && (builder || !gateOff) && autoTools?.includes("fs_write") ? Math.round(clampNum(Number(body.kono_gate_rounds) || (builder ? 10 : 6), 1, 12)) : 0;
let gateRounds = 0;
const gateCaps = toolCaps(c, state.reqModel, body.kono_runner === true);
const baseToolChoice = workspaceToolRequired ? (body.tool_choice ?? undefined) : completionOptions.tool_choice;
const startSig = gateMax ? await state.lifetime.wait(async () => (workspaceSigFor(gateCaps).catch(() => ""))) : "";
const gateSinceAt = Date.now();
const runGate = async (round: number, waitRuntimeMs: number): Promise<GateVerdict | null> => {
      if (!gateMax || gateRounds >= gateMax || master.signal.aborted) return null;
      // Sub-agents answer for their own part; testing the whole app is the lead agent's (or a tester's) job.
      const v = await state.lifetime.wait(async () => (buildGate(gateCaps, { startSig, force: body.kono_gate === "always", tests: !(effectiveDepth >= 1), tasks: !(effectiveDepth >= 1), modern: !(effectiveDepth >= 1), review: !(effectiveDepth >= 1), waitRuntimeMs, attempt: gateRounds, sinceAt: gateSinceAt, signal: master.signal })
        .catch((e) => { root.event("build_gate_error", { error: errText(e).slice(0, 200) }); return null; })));
      if (!v || v.done) {
        if (v && v.summary.reason !== "unchanged" && v.summary.reason !== "empty") root.event("build_gate", { pass: true, rounds: gateRounds });
        return null;
      }
      gateRounds += 1;
      agentRounds = Math.max(agentRounds, Math.min(64, round + 10));
      if (clientToolNames.length === 0) completionOptions.tool_choice = baseToolChoice;
      root.event("build_gate", { pass: false, gate_round: gateRounds, static_errors: Number(v.summary.static_errors ?? 0), runtime_errors: Number(v.summary.runtime_errors ?? 0) });
      return v;
    };

  // Server mode logging (Packet B): trace root span attrs + one log line per
  // turn, so the operator can see WHY the turn behaved the way it did —
  // modes, merged rounds/gate, read-only-ness, preamble/RAG/tests — next to
  // the timeline's Mode row, not buried.
  const gateLabel = gateOff ? "off" : body.kono_gate === "always" ? "always" : "auto";
  const readOnlyTurn = autoTools ? !autoTools.includes("fs_write") : false;
  root.set({
    "kono.modes": modes.join(","),
    "kono.component": component || "none",
    "kono.has_verifier": hasVerifier,
    "kono.derived.rounds": agentRounds,
    "kono.derived.gate": gateLabel,
    "kono.derived.gate_rounds": gateMax,
    "kono.derived.tools": declaredTools.length,
    "kono.derived.readonly": readOnlyTurn,
    "kono.derived.preamble": body.kono_preamble !== false,
    "kono.derived.rag": body.kono_rag !== false,
    "kono.derived.tests": testChecks.length,
  });
  console.log(turnLogLine({
    modes,
    component,
    rounds: agentRounds,
    gate: gateLabel,
    gateRounds: gateMax,
    continueOn: body.kono_continue !== false,
    tools: declaredTools.length,
    readonly: readOnlyTurn,
    preamble: body.kono_preamble !== false,
    rag: body.kono_rag !== false,
    tests: testChecks.length,
    hasVerifier,
    compute: learnCtx.compute.mode,
    traceId: root.traceId,
  }));

  return {
    body,
    messages,
    declaredTools,
    clientToolNames,
    agentRounds,
    taskCtx,
    originalUserText,
    stallArtifact,
    stallMax,
    artifactBudget,
    planeActive,
    workspaceToolRequired,
    learnCtx,
    completionOptions,
    mode,
    ranked,
    master,
    dispatch,
    meta,
    // Live accessors: runGate mutates both counters; returning bare numbers
    // froze agentRounds at its initial value and gateRounds at 0 in the loops.
    agentRoundsNow: () => agentRounds,
    gateRoundsNow: () => gateRounds,
    baseToolChoice,
    runGate,
  };
}

export type ChatSetup = Awaited<ReturnType<typeof prepareChatSetup>>;
