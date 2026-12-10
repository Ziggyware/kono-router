import { timeoutSetting } from "../../engine/dispatch/timeouts.ts";
/** Normalize chat requests, prepare routing context/budgets, and configure dispatch. */
import { DEFAULT_MODEL_ID, DEFAULT_TEMPERATURE } from "../../constants.ts";
import { classifyFailure, isAdminContext, normalizeMessages, preferFailure, toolCaps } from "../../engine/dispatch.ts";
import { contextualPosterior, resetBenchedEndpoints } from "../../engine/learning.ts";
import { PROVIDERS, activeProviderList, allSweepCandidates, getRankedCandidates } from "../../engine/providers.ts";
import { withRequestPolicy } from "../../engine/request-policy.ts";
import { artifactOutputTokens, maxStallContinuations, wantsArtifactRequest } from "../../engine/stall.ts";
import { shouldRequireInitialTool } from "../../engine/dispatch/reasoning.ts";
import { hydrateForgedTools, hydrateLearning, learningKappa } from "../../hydrate.ts";
import { DEFAULT_STRATEGY_ARMS, PROMPT_VARIANTS, armsForClass, chooseThompson, classifyTask, decideCompute, effectivePosterior, emptyCell, rankLessons } from "../../learning.ts";
import type { BanditCandidate } from "../../learning.ts";
import { clamp as clampNum, modelSimilarity } from "../../math.ts";
import { ARM_CELLS, L1_CACHE, LESSONS, kv } from "../../state.ts";
import { workspaceBrief, workspaceSigFor } from "../../toolbox/project.ts";
import { buildGate } from "../../toolbox/testing.ts";
import type { GateVerdict } from "../../toolbox/testing.ts";
import { autoToolsForClass, mergeToolDeclarations, resolveAutoToolNames, toToolSpecs, toolPreamble } from "../../tools.ts";
import type { Json, RankOptions, RoutingMode, ScoredCandidate } from "../../types.ts";
import { armCellKey, classifyPromptIntent, errText, extractMessageText, logErr, maxToolRounds, toolNamespace, toolPlaneEnabled } from "../../util.ts";
import { ESCALATION_POLICY, SWEEP_POLICY, WIDE_POLICY, combineSignals, hedgedDispatch } from "../chat-dispatch.ts";
import type { Dispatched, HedgePolicy } from "../chat-dispatch.ts";
import { armGlobalPosterior, loadStrategyArms } from "../chat-learning.ts";
import type { LearnCtx } from "../chat-learning.ts";
import type { Context } from "hono";
import type { Span } from "../../trace.ts";
import type { ChatRequestState } from "./state.ts";
import { clientToolNamesFrom } from "./tool-names.ts";
import { userTextContext } from "./request-text.ts";
import { buildCompletionOptions } from "./sampling.ts";
import { retrieveWorkspaceRagContext } from "../../toolbox/context-rag.ts";

export async function prepareChatSetup(c: Context, root: Span, state: ChatRequestState) {
  const { tried } = state;
const body = await c.req.json().catch(() => ({} as Json)) as Json;
for (const k of ["tools", "rounds", "builder", "gate", "gate_rounds", "runner", "tests", "preamble", "continue", "continue_rounds"]) {
      const legacy = `nokey_${k}`;
      if (body[`kono_${k}`] === undefined && body[legacy] !== undefined) body[`kono_${k}`] = body[legacy];
    }
root.io("request", body);
const messages = normalizeMessages(body.messages, body.prompt);
state.reqModel = String(body.model || DEFAULT_MODEL_ID);
const reqModelLower = state.reqModel.toLowerCase();
state.wantsStream = Boolean(body.stream);
const clientTools = Array.isArray(body.tools) ? (body.tools as unknown[]) : [];
const builder = body.kono_builder === true;
let autoRequest = body.tools === "auto" || body.tools === true
      ? "auto"
      : body.kono_tools ?? c.req.header("x-kono-tools") ?? c.req.header("x-nokey-tools") ?? undefined;
if (builder && autoRequest === undefined && clientTools.length === 0) autoRequest = "auto";
if (toolPlaneEnabled()) await hydrateForgedTools().catch(logErr);
let autoTools = toolPlaneEnabled() ? resolveAutoToolNames(autoRequest)?.filter((n) => !(n === "agent_team" || n === "agent_workflow") || !(Number(c.req.header("x-kono-depth") ?? c.req.header("x-nokey-depth") ?? 0) >= 1)) ?? null : null;
if (autoTools && !builder && (autoRequest === "auto" || autoRequest === true || autoRequest === "*")) {
      const earlyCtx = classifyTask({
        messages,
        hasTools: true,
        toolChoice: body.tool_choice,
        responseFormat: body.response_format,
        reasoningEffort: typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined,
      });
      autoTools = autoToolsForClass(earlyCtx.taskClass, autoTools);
    }
const declaredTools = autoTools ? mergeToolDeclarations(clientTools, { names: autoTools }) : clientTools;
if (autoTools && isAdminContext(c)) {
      if (!autoTools.includes("retire_tool")) autoTools.push("retire_tool");
      declaredTools.push(...(toToolSpecs({ names: ["retire_tool"], includeAdmin: true }) as Json[]));
    }
const hasTools = declaredTools.length > 0;
const clientToolNames = clientToolNamesFrom(clientTools);
const roundsRequest = builder && typeof body.kono_rounds !== "number" ? 24 : body.kono_rounds;
let agentRounds = autoTools ? maxToolRounds(roundsRequest) : 0;
const tenant = toolNamespace(c);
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
const hasTests = Array.isArray(body.kono_tests) && body.kono_tests.length > 0;
const hasVerifier = taskCtx.taskClass === "math" || taskCtx.taskClass === "json" ||
      taskCtx.taskClass === "tool" || (taskCtx.taskClass === "code" && hasTests);
await hydrateLearning().catch(logErr);
const armDefs = await loadStrategyArms().catch(() => DEFAULT_STRATEGY_ARMS);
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
      let briefTimer: ReturnType<typeof setTimeout> | undefined;
      const brief = autoTools.includes("fs_read")
        ? await Promise.race([
          workspaceBrief({ kv, namespace: toolNamespace(c) }).catch(() => null),
          new Promise<null>((r) => { briefTimer = setTimeout(() => r(null), 1200); }),
        ]).finally(() => clearTimeout(briefTimer))
        : null;
      if (brief) messages.unshift({ role: "system", content: brief });
      // Local RAG retrieval: source code, file structure, tool calls, chat context.
      const ragEnabled = body.kono_rag !== false;
      if (ragEnabled) {
        const ragQuery = originalUserText.slice(0, 600).trim();
        if (ragQuery) {
          let ragTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const rag = await Promise.race([
              retrieveWorkspaceRagContext({
                signal: c.req.raw.signal,
                now: Date.now(),
                deadlineMs: Date.now() + 1800,
                locals: {},
                caps: { kv, namespace: toolNamespace(c) },
              } as any, {
                query: ragQuery,
                k: 6,
                budgetChars: 3200,
                includeStructure: true,
                chat: messages.slice(-12).map((m: any) => ({ role: m.role, name: m.name, content: typeof m.content === "string" ? m.content.slice(0, 700) : "" })),
              }),
              new Promise<null>((r) => { ragTimer = setTimeout(() => r(null), 1800); }),
            ]).finally(() => clearTimeout(ragTimer));
            if (rag && Array.isArray((rag as any).hits) && (rag as any).hits.length) {
              const hits = (rag as any).hits as Array<any>;
              const ctxBlock = [
                `[Local RAG context — workspace ${String((rag as any).workspace_sig || "").slice(0, 12)} · ${Number((rag as any).files_indexed || 0)} files indexed · ${Number((rag as any).indexed_chunks || 0)} chunks · query=${JSON.stringify(ragQuery.slice(0, 120))}]`,
                ...hits.slice(0, 6).map((h, i) => `[${i + 1}] ${String(h.source ?? "")} (${String(h.kind ?? "")}, score ${String(h.score ?? "")})\n${String(h.text ?? "").slice(0, 900)}`),
                "Use this retrieved context when relevant. For precise edits, still read the exact file/symbol before changing it.",
              ].join("\n\n");
              messages.unshift({ role: "system", content: ctxBlock });
              root.event("rag_context", { hits: hits.length, files: Number((rag as any).files_indexed || 0), chunks: Number((rag as any).indexed_chunks || 0), ms: Number((rag as any).took_ms || 0) });
            }
          } catch { /* best-effort RAG */ }
        }
      }
      messages.unshift({ role: "system", content: toolPreamble(autoTools) });
    }
messages.splice(0, messages.length, ...withRequestPolicy(messages));
const { hasVisionPayload } = extractMessageText(messages);
try {
      state.endpointsAvailable = (await activeProviderList()).length;
    } catch {
      state.endpointsAvailable = PROVIDERS.filter((p) => p.isConfigured()).length;
    }
const completionOptions = buildCompletionOptions(body, artifactBudget, hasTools, declaredTools);
const workspaceToolRequired = shouldRequireInitialTool(planeActive, stallArtifact, clientToolNames, body.tool_choice);
if (workspaceToolRequired) completionOptions.tool_choice = "required";
const workspaceEffortDefaulted = planeActive && stallArtifact && !completionOptions.reasoning_effort;
if (workspaceEffortDefaulted) completionOptions.reasoning_effort = "low";
if (!builder && learnCtx.arm.temperatureDelta !== 0) {
      completionOptions.temperature = Number(
        clampNum((completionOptions.temperature ?? DEFAULT_TEMPERATURE) + learnCtx.arm.temperatureDelta, 0, 2).toFixed(2),
      );
    }
const mode: RoutingMode = reqModelLower.includes("auto")
      ? classifyPromptIntent(messages, hasTools, completionOptions.reasoning_effort)
      : reqModelLower.includes("fast")
      ? "fast"
      : reqModelLower.includes("code")
      ? "code"
      : reqModelLower.includes("reason") || reqModelLower.includes("think")
      ? "reasoning"
      : "smart";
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
      workspace_reasoning_effort_defaulted: workspaceEffortDefaulted,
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
        return await getRankedCandidates(m, builder, false, { ...o, toolAware });
      } catch (err) {
        console.error(`[rank] ${m} ranking failed:`, err);
        return [];
      }
    };
const rankSpan = root.child("rank", { mode });
let ranked = await safeRanked(mode, builder
      ? { taskClass: taskCtx.taskClass, tenant, verifiedOnly: true }
      : { taskClass: taskCtx.taskClass, tenant });
if (ranked.length === 0 && hasVisionPayload) ranked = await getRankedCandidates(mode, builder, hasVisionPayload, { toolAware }).catch(() => []);
if (ranked.length === 0) ranked = await safeRanked(mode, { unrestricted: true });
if (ranked.length === 0) ranked = await allSweepCandidates(mode).catch(() => []);
const isVirtualModel = reqModelLower.startsWith("free:") || reqModelLower.startsWith("kono-image");
let nearMatches = 0;
if (!isVirtualModel && ranked.length > 1) {
      // Treat provider-qualified ids (e.g. company/model-name) as aliases for
      // their model name in the chat picker. Put every exact-name endpoint
      // first so a failed request can fall through to another provider serving
      // the same model before trying a merely similar model.
      const modelName = (id: string) => id.toLowerCase().split("/").filter(Boolean).at(-1) ?? id.toLowerCase();
      const requestedName = modelName(reqModelLower);
      const scored = ranked.map((cand, i) => ({
        cand,
        i,
        exactName: modelName(cand.modelId) === requestedName,
        sim: Math.max(
          modelSimilarity(reqModelLower, cand.modelId.toLowerCase()),
          modelSimilarity(reqModelLower, cand.tupleId.toLowerCase()),
          modelSimilarity(requestedName, modelName(cand.modelId)),
        ),
      }));
      const exact = scored.filter((x) => x.exactName).map((x) => x.cand);
      const near = scored.filter((x) => !x.exactName && x.sim >= 0.30)
        .sort((a, b) => b.sim - a.sim || a.i - b.i)
        .map((x) => x.cand);
      const rest = scored.filter((x) => !x.exactName && x.sim < 0.30).map((x) => x.cand);
      nearMatches = exact.length + near.length;
      ranked = [...exact, ...near, ...rest];
    }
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
const timeoutMs = timeoutSetting(`KONO_CHAT_TIMEOUT_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 300_000 : 120_000);
const master = new AbortController();
state.globalTimeout = setTimeout(() => master.abort(new Error(`TIMEOUT_GLOBAL: ${timeoutMs}ms`)), timeoutMs);
c.req.raw.signal.addEventListener("abort", () => master.abort(new Error("CLIENT_DISCONNECTED")), { once: true });
const untried = (xs: ScoredCandidate[]) => xs.filter((cand) => !tried.has(cand.tupleId));
const dedupe = (xs: ScoredCandidate[]): ScoredCandidate[] => {
      const seen = new Set<string>();
      const out: ScoredCandidate[] = [];
      for (const x of xs) {
        if (seen.has(x.tupleId) || tried.has(x.tupleId)) continue;
        seen.add(x.tupleId);
        out.push(x);
      }
      return out;
    };
const tiers: Array<{
      label: string;
      cap: number;
      pool: () => Promise<ScoredCandidate[]>;
      allowRetried?: boolean;
      policy?: HedgePolicy;
      budgetMs: number;
    }> = [
      {
        label: "mode-ranked",
        cap: Math.round(clampNum(Number(Deno.env.get("MESH_RACE_TIER1_ATTEMPTS")) || 12, 1, 500)),
        pool: () => Promise.resolve(ranked),
        budgetMs: timeoutSetting(`KONO_CHAT_TIER1_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 30_000 : mode === "fast" ? 10_000 : 15_000),
      },
      {
        label: "cross-lane-proven",
        cap: 32,
        policy: ESCALATION_POLICY,
        budgetMs: timeoutSetting(`KONO_CHAT_TIER2_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 20_000 : 10_000),
        pool: async () => {
          const proven: RankOptions = { includeCoolingDown: true, verifiedOnly: true };
          const lanes: RoutingMode[] = ["fast", "smart", "code", "reasoning"];
          const ordered = [mode, ...lanes.filter((m) => m !== mode)];
          const parts: ScoredCandidate[] = [];
          for (const lane of ordered) parts.push(...await safeRanked(lane, proven));
          return dedupe(parts);
        },
      },
      {
        label: "full-catalog",
        cap: 256,
        policy: WIDE_POLICY,
        budgetMs: timeoutSetting(`KONO_CHAT_TIER3_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 20_000 : 10_000),
        pool: async () => untried(await safeRanked(mode, { unrestricted: true })),
      },
      {
        label: "exhaustive-endpoint-sweep",
        cap: 10_000,
        allowRetried: true,
        policy: SWEEP_POLICY,
        budgetMs: timeoutSetting(`KONO_CHAT_TIER4_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 20_000 : 10_000),
        pool: async () => {
          try {
            return await allSweepCandidates(mode);
          } catch (err) {
            console.error("[sweep] candidate build failed:", err);
            return [];
          }
        },
      },
    ];
let stickyTupleId: string | null = null;
const dispatchOnce = async (): Promise<Dispatched> => {
      let err: unknown = null;
      for (const [i, tier] of tiers.entries()) {
        if (master.signal.aborted) throw master.signal.reason;
        let candidates: ScoredCandidate[] = [];
        try {
          const poolList = await tier.pool();
          if (builder && stickyTupleId) {
            const si = poolList.findIndex((x) => x.tupleId === stickyTupleId);
            if (si > 0) poolList.unshift(poolList.splice(si, 1)[0]);
          }
          candidates = poolList.slice(0, tier.cap);
        } catch (e) {
          console.error(`[race] tier ${i + 1} pool failed:`, e);
          continue;
        }
        if (candidates.length === 0) continue;
        // The sweep intentionally re-attempts tuples tried in earlier tiers
        // (transient errors + fresh protocol negotiation), tracked separately.
        const tierTried = tier.allowRetried ? new Set<string>() : tried;
        // Anytime control: every tier has a hard budget. When it expires only
        // THIS tier is cut (not the request), so escalation always progresses.
        const tierCtrl = new AbortController();
        const tierSignal = combineSignals(master.signal, tierCtrl.signal);
        const tierDeadline = setTimeout(
          () => tierCtrl.abort(new Error(`TIER_BUDGET: ${tier.label} exceeded ${tier.budgetMs}ms`)),
          tier.budgetMs,
        );
        const tierSpan = root.child("tier", { tier: i + 1, label: tier.label, candidates: candidates.length, budget_ms: tier.budgetMs });
        try {
          const won = await hedgedDispatch(
            candidates, mode, messages, completionOptions, tierSignal,
            tierTried, tier.cap, tierSpan, tier.policy,
          );
          clearTimeout(tierDeadline);
          if (tier.allowRetried) for (const id of tierTried) tried.add(id);
          tierSpan.end("ok", { winner: won.cand.tupleId, attempted: tierTried.size });
          if (builder) stickyTupleId = won.cand.tupleId;
          return won;
        } catch (e) {
          clearTimeout(tierDeadline);
          if (tier.allowRetried) for (const id of tierTried) tried.add(id);
          err = err ? preferFailure([err, e]) : e;
          state.lastErr = err;
          tierSpan.end("error", { attempted: tierTried.size, error: errText(e).slice(0, 200) });
          console.warn(`[race] tier ${i + 1} (${tier.label}) exhausted: ${errText(e)}`);
          if (master.signal.aborted) break;
        }
      }
      throw err ?? new Error("All configured endpoints exhausted");
    };
const BENCH_RESET_WAITS_MS = [timeoutSetting("KONO_CHAT_BENCH_WAIT_MS", 1_000, 10_000)];
const dispatch = async (): Promise<Dispatched> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await dispatchOnce();
        } catch (e) {
          if (master.signal.aborted || attempt >= BENCH_RESET_WAITS_MS.length) throw e;
          const text = errText(e);
          const failure = classifyFailure(e);
          // Safety blocks / context overflow / bad auth will fail identically on every
          // retry of the same conversation — surface the real reason immediately.
          if (!failure.penalizesModel || ["auth", "bad_request", "waf_challenge"].includes(failure.kind)) throw e;
          const rateLimited = failure.kind === "rate_limit" || /429|rate.?limit|too many requests/i.test(text);
          const catalogBenched = /All configured endpoints exhausted/i.test(text);
          const lifted = rateLimited || catalogBenched
            ? await resetBenchedEndpoints().catch(() => 0)
            : 0;
          if (lifted === 0 && (!rateLimited || attempt >= 1)) throw e;
          const waitMs = BENCH_RESET_WAITS_MS[attempt];
          root.event("bench_reset_retry", { attempt: attempt + 1, lifted, wait_ms: waitMs, error: text.slice(0, 160) });
          console.warn(`[race] ${rateLimited ? "rate-limit wall" : "benched catalog"}: lifted ${lifted} bench(es); retry ${attempt + 1}/${BENCH_RESET_WAITS_MS.length} in ${waitMs}ms`);
          tried.clear();
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(t);
              master.signal.removeEventListener("abort", done);
              resolve();
            };
            const t = setTimeout(done, waitMs);
            if (master.signal.aborted) done();
            else master.signal.addEventListener("abort", done, { once: true });
          });
          if (master.signal.aborted) throw e;
        }
      }
    };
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
const startSig = gateMax ? await workspaceSigFor(gateCaps).catch(() => "") : "";
const gateSinceAt = Date.now();
const runGate = async (round: number, waitRuntimeMs: number): Promise<GateVerdict | null> => {
      if (!gateMax || gateRounds >= gateMax || master.signal.aborted) return null;
      // Sub-agents answer for their own part; testing the whole app is the lead agent's (or a tester's) job.
      const v = await buildGate(gateCaps, { startSig, force: body.kono_gate === "always", tests: !(Number(c.req.header("x-kono-depth") ?? c.req.header("x-nokey-depth") ?? 0) >= 1), waitRuntimeMs, attempt: gateRounds, sinceAt: gateSinceAt, signal: master.signal })
        .catch((e) => { root.event("build_gate_error", { error: errText(e).slice(0, 200) }); return null; });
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
