# Runtime timing source inventory

Generated with `deno task timing:audit --markdown`. This is a review inventory, not a claim that every match is a user setting. Timer calls, named durations and top-level schedules are included; elapsed metrics and per-call inputs may also appear. Numeric CSS transitions and code snippets are presentation/example data, not operational controls. See [settings audit](tool-settings-audit.md) for coverage and remaining fixed policies.

| Source | Kind | Expression |
|---|---|---|
| compiler/index.ts:26 | timer | setTimeout(() => ctrl.abort(new Error("compile budget exhausted")), clampInt(o.budgetMs, 1_000, 600_000, operationalNumber("KONO_COMPILER_BUDGET_MS"))) |
| compiler/index.ts:26 | timer | operationalNumber("KONO_COMPILER_BUDGET_MS") |
| compiler/schedule.ts:33 | duration | settle = (id: string) => { for (const c of children.get(id)!) { pending.set(c, pending.get(c)! - 1); if (pending.get(c) !== 0) continue; const bad = node.get(c)!.deps.find((d) => runs.get(d)?.status !== "ok"); if (bad) { finish(c, { status: "skipped", error: 'upstream ${bad} ${runs.get(bad)!.status}', code: "UPSTREAM_FAILED" }, performance.now(), performance.now()); settle(c); } else ready.push(c); } } |
| compiler/schedule.ts:46 | duration | rank_ms: r1(rank.get(id)!) |
| compiler/schedule.ts:46 | duration | start_ms: r1(start - t0) |
| compiler/schedule.ts:46 | duration | end_ms: r1(end - t0) |
| compiler/schedule.ts:96 | duration | makespan_ms: r1(makespan) |
| compiler/schedule.ts:97 | duration | work_ms: r1(work) |
| compiler/schedule.ts:98 | duration | critical_path_ms: r1(Math.max(0, ...finishAt.values())) |
| constants.ts:42 | root-duration | /** providerId -> benched-until (epoch ms). Auth/credits/WAF failures bench a whole provider for KONO_PROVIDER_FATAL_MS; ranked pools skip it (sweep still re-attempts, mirroring the breaker). */ |
| constants.ts:72 | root-duration | export const LEARN_TTL_MS = 30_000; |
| constants.ts:76 | root-duration | export const FORGED_TTL_MS = 30_000; |
| engine/arena-prior.ts:23 | duration | REFRESH_MS = 24 * 3600_000 |
| engine/arena-prior.ts:124 | timer | AbortSignal.timeout(15_000) |
| engine/conn-gate.ts:39 | duration | AGING_MS = 5_000 |
| engine/core.ts:46 | timer | setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")) |
| engine/core.ts:46 | timer | operationalNumber("KONO_CAS_RETRY_BASE_MS") |
| engine/core.ts:46 | timer | operationalNumber("KONO_CAS_RETRY_JITTER_MS") |
| engine/core.ts:76 | duration | TOOL_SKILL_TTL_MS = 30_000 |
| engine/deadline.ts:51 | timer | setTimeout(() => { const error = new Error('TIMEOUT_UPSTREAM_${phase}: ${ms}ms'); abort(error); reject(error); }, ms) |
| engine/deadline.ts:70 | duration | RUN_WALL_BUDGET_MS = 1_800_000 |
| engine/deadline.ts:116 | duration | TTFT_SLO_MS = 60_000 |
| engine/deadline.ts:124 | duration | PHASE_ADMIT_MS = 1_500 |
| engine/deadline.ts:138 | duration | PHASE_WIDEN_MS = 6_000 |
| engine/deadline.ts:157 | duration | SHAPE_QUARANTINE_MS = 600_000 |
| engine/deadline.ts:211 | timer | operationalNumber("KONO_UPSTREAM_ERROR_BODY_MS") |
| engine/deadline.ts:227 | duration | UPSTREAM_SILENCE_BUDGET_MS = 30_000 |
| engine/deadline.ts:239 | duration | UPSTREAM_SILENCE_BUDGET_REASONING_MS = 90_000 |
| engine/deadline.ts:268 | duration | NO_USABLE_OUTPUT_HARD_BOUND_MS = 900_000 |
| engine/deadline.ts:282 | duration | CHECKPOINT_SAVE_TIMEOUT_MS = 10_000 |
| engine/deadline.ts:304 | duration | PATCH_DECISION_TIMEOUT_MS = 0 |
| engine/deadline.ts:313 | duration | ASK_USER_TIMEOUT_MS = 0 |
| engine/deadline.ts:356 | timer | operationalNumber("KONO_CHAT_HEDGE_MIN_MS") |
| engine/deadline.ts:359 | timer | operationalNumber("KONO_CHAT_HEDGE_MAX_MS") |
| engine/deadline.ts:382 | duration | DEFAULT_TOOL_TIMEOUT_MS = 4_000 |
| engine/deadline.ts:383 | duration | MAX_TOOL_TIMEOUT_MS = 900_000 |
| engine/deadline.ts:399 | timer | operationalNumber(toolTimeoutKey(name)) |
| engine/deadline.ts:409 | timer | operationalNumber("KONO_PREFLIGHT_SPECIALIST_MS") |
| engine/dispatch/exhaustion.ts:35 | duration | PROVIDER_EXHAUSTION_DEADLINE_MS = 900_000 |
| engine/dispatch/exhaustion.ts:183 | duration | deadline = now() + (opts.deadlineMs ?? providerExhaustionDeadlineMs()) |
| engine/dispatch/failure.ts:134 | duration | cooldownSec = opts.cooldownSec ?? ({ content_policy: 0, context_length: 0, bad_request: 20, not_found: 120, rate_limit: clampSec(opts.retryAfterSec ?? 120, 30, 900), // 30s floor: a tiny Retry-After still paces quota recovery waf_challenge: 300, auth: 900, credits: 600, provider_block: 45, wrong_shape: 120, timeout: 60, upstream: 60, aborted: 0, } as const)[kind] |
| engine/dispatch/failure.ts:145 | duration | timeout: 60 |
| engine/dispatch/failure.ts:209 | duration | wait = retryAfterSec ? ' (retry in ~${retryAfterSec}s)' : "" |
| engine/dispatch/failure.ts:322 | duration | timeout: 1 |
| engine/dispatch/normalize.ts:189 | duration | timeoutMs: o.timeoutMs |
| engine/dispatch/normalize.ts:209 | duration | timeoutMs: o.timeoutMs |
| engine/dispatch/read-idle.ts:73 | duration | waitMs = Math.min(ms, remainingBudget) |
| engine/dispatch/read-idle.ts:75 | timer | setTimeout(() => resolve(true), waitMs) |
| engine/dispatch/read-idle.ts:105 | timer | setTimeout(resolve, Math.max(0, remaining)) |
| engine/dispatch/skills.ts:80 | timer | setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")) |
| engine/dispatch/skills.ts:80 | timer | operationalNumber("KONO_CAS_RETRY_BASE_MS") |
| engine/dispatch/skills.ts:80 | timer | operationalNumber("KONO_CAS_RETRY_JITTER_MS") |
| engine/dispatch/upstream.ts:81 | timer | setTimeout(() => { void reader.cancel().catch(() => {}); resolve(new Uint8Array(0)); }, upstreamErrorBodyMs()) |
| engine/dispatch/upstream.ts:213 | duration | budget_ms: readMonitor.budgetMs |
| engine/dispatch/upstream.ts:213 | duration | remaining_ms: readMonitor.pendingSince === undefined ? null : Math.max(0, Math.round(readMonitor.budgetMs - (performance.now() - readMonitor.pendingSince))) |
| engine/dispatch/upstream.ts:215 | duration | stall_ms: info.stallMs |
| engine/google-auth.ts:93 | duration | SESSION_TTL_MS = 90 * 24 * 3600 * 1000 |
| engine/google-auth.ts:222 | timer | AbortSignal.timeout(10_000) |
| engine/history-compress.ts:256 | timer | operationalNumber("KONO_HISTORY_COMPRESS") |
| engine/history-compress.ts:257 | timer | operationalNumber("KONO_HISTORY_BUDGET_TOKENS") |
| engine/history-compress.ts:258 | timer | operationalNumber("KONO_HISTORY_RECENT_TOKENS") |
| engine/history-compress.ts:259 | timer | operationalNumber("KONO_HISTORY_MESSAGE_TOKENS") |
| engine/learning.ts:71 | timer | setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * Math.min(10, operationalNumber("KONO_CAS_RETRY_JITTER_MS"))) |
| engine/learning.ts:71 | timer | operationalNumber("KONO_CAS_RETRY_BASE_MS") |
| engine/learning.ts:71 | timer | operationalNumber("KONO_CAS_RETRY_JITTER_MS") |
| engine/learning.ts:211 | duration | BREAKER_OPEN_MS = 300000 |
| engine/learning.ts:270 | timer | setTimeout(() => { tupleFlushTimer = undefined; void flushTupleRecords(); }, tupleFlushMs()) |
| engine/learning.ts:344 | duration | ewma_ttft_ms: Math.exp(posterior.mu) |
| engine/learning.ts:432 | timer | operationalNumber("KONO_PROVIDER_BREAKER_OPEN_MS") |
| engine/learning.ts:436 | timer | operationalNumber("KONO_PROVIDER_BREAKER_OPEN_MS") |
| engine/learning.ts:448 | duration | cooldownMs = Math.max(f.cooldownSec * 1000, jittered) |
| engine/learning.ts:456 | duration | ewma_ttft_ms: f.kind === "rate_limit" ? r.ewma_ttft_ms : Math.min(18000, r.ewma_ttft_ms * 1.4) |
| engine/log-dedupe.ts:16 | timer | setTimeout(() => { if (seen.get(key) === entry) { if (entry.count > 1) log('${entry.msg} (×${entry.count})'); seen.delete(key); } }, windowMs) |
| engine/mesh/delegation.ts:43 | duration | DELEGATION_TTL_MS = 3_600_000 |
| engine/mesh/forged.ts:339 | duration | timeout_ms: input.timeout_ms === undefined ? undefined : Math.round(clampNum(Number(input.timeout_ms) \|\| 4000, 100, 30_000)) |
| engine/mesh/forged.ts:364 | duration | timeoutMs: def.timeout_ms |
| engine/mesh/status.ts:175 | duration | ewma_ttft_ms: m.ewmaTtftMs |
| engine/mesh/tools.ts:53 | duration | ewma_ttft_ms: c.ewmaTtftMs |
| engine/mesh/tools.ts:55 | duration | expected_ms: c.expectedFastMs |
| engine/mesh/tools.ts:160 | duration | expected_ms: c.expectedFastMs |
| engine/mesh/tools.ts:245 | duration | timeout_ms: { type: "integer", minimum: 100, maximum: 30000 } |
| engine/onnx-chat.ts:58 | timer | setTimeout(() => { void unloadOnnxModel(); }, ms) |
| engine/onnx-chat.ts:100 | duration | timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('${label} timed out after ${ms}ms')), ms); timer.unref?.(); }) |
| engine/onnx-chat.ts:101 | timer | setTimeout(() => reject(new Error('${label} timed out after ${ms}ms')), ms) |
| engine/onnx-chat.ts:333 | duration | inference_ms: reply.ms |
| engine/provider-intel.ts:37 | duration | FAILURE_HALF_LIFE_MS = 6 * 3600_000 |
| engine/providers/candidates.ts:106 | duration | ewma_ttft_ms: 2500 |
| engine/providers/candidates.ts:246 | timer | setTimeout(() => ctrl.abort(), operationalNumber("KONO_CANDIDATE_PROBE_MS")) |
| engine/providers/candidates.ts:246 | timer | operationalNumber("KONO_CANDIDATE_PROBE_MS") |
| engine/providers/candidates.ts:318 | timer | setTimeout(() => ctrl.abort(), operationalNumber("KONO_CANDIDATE_AUDIT_MS")) |
| engine/providers/candidates.ts:318 | timer | operationalNumber("KONO_CANDIDATE_AUDIT_MS") |
| engine/providers/sync.ts:117 | duration | ewma_ttft_ms: 2500.0 |
| engine/providers/sync.ts:166 | timer | setTimeout(() => ctrl.abort(), operationalNumber("KONO_PROVIDER_SYNC_MS")) |
| engine/providers/sync.ts:166 | timer | operationalNumber("KONO_PROVIDER_SYNC_MS") |
| engine/registry.ts:262 | timer | setTimeout(() => ctrl.abort(), operationalNumber("KONO_REGISTRY_FETCH_MS")) |
| engine/registry.ts:262 | timer | operationalNumber("KONO_REGISTRY_FETCH_MS") |
| engine/response-cache.ts:41 | duration | TTL_MS: Record<string, number> = { "/health": 30_000, "/v1/models": 60_000, "/v1/tools": 30_000, "/v1/tools/disabled": 15_000, "/v1/rag/collections": 15_000, } |
| engine/response-cache.ts:74 | duration | cooldownMs = () => { const n = Number(Deno.env.get("KONO_CACHE_COOLDOWN_MS")); return Number.isFinite(n) && n >= 0 ? n : 5 * 60_000; } |
| engine/response-cache.ts:89 | duration | cooldown_ms: cooldownMs() |
| engine/response-cache.ts:126 | duration | ageMs: null |
| engine/response-cache.ts:172 | duration | ttl = c.req.method === "GET" ? TTL_MS[c.req.path] : undefined |
| engine/response-cache.ts:193 | duration | ageMs: Math.max(0, now - (entry.expiresAt - ttl)) |
| engine/response-cache.ts:274 | duration | ageMs: null |
| engine/response-cache.ts:280 | duration | ageMs: null |
| engine/response-cache.ts:295 | duration | ageMs: null |
| engine/response-cache.ts:308 | duration | ageMs: null |
| engine/response-cache.ts:315 | duration | ageMs: null |
| engine/speciation/dispatch.ts:42 | timer | setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")) |
| engine/speciation/dispatch.ts:42 | timer | operationalNumber("KONO_CAS_RETRY_BASE_MS") |
| engine/speciation/dispatch.ts:42 | timer | operationalNumber("KONO_CAS_RETRY_JITTER_MS") |
| engine/speciation/dispatch.ts:160 | duration | deadline = new Promise<never>((_resolve, reject) => { const abort = () => reject(ctrl.signal.reason ?? new Error("TOOL_TIMEOUT")); ctrl.signal.addEventListener("abort", abort, { once: true }); if (ctrl.signal.aborted) abort(); }) |
| engine/speciation/dispatch.ts:165 | timer | setTimeout( () => ctrl.abort(new Error('TOOL_TIMEOUT: variant ${def.variant_id} exceeded ${Math.max(1, Math.round(budgetMs))}ms')), Math.max(1, Math.round(budgetMs)), ) |
| engine/speciation/dispatch.ts:172 | duration | deadlineMs: performance.now() + budgetMs |
| engine/speciation/gauntlet.ts:18 | timer | setTimeout(() => ctrl.abort(new Error("PROBE_TIMEOUT")), deadlineMs) |
| engine/speciation/gauntlet.ts:25 | duration | deadlineMs: performance.now() + deadlineMs |
| engine/speciation/gauntlet.ts:77 | duration | timeout_ms: candidate.timeout_ms |
| engine/speciation/operators.ts:29 | duration | timeout_ms: parent.timeout_ms |
| engine/speciation/operators.ts:120 | duration | timeout_ms: next |
| engine/speciation/operators.ts:143 | timer | AbortSignal.timeout(operationalNumber("KONO_SPECIATION_GENERATE_MS")) |
| engine/speciation/operators.ts:143 | timer | operationalNumber("KONO_SPECIATION_GENERATE_MS") |
| engine/speciation/select.ts:64 | duration | timeout_ms: winner.timeout_ms |
| engine/speciation/store.ts:126 | timer | operationalNumber("KONO_SPECIATION_REFRESH_MS") |
| engine/speciation/store.ts:177 | duration | timeout_ms: def.timeout_ms |
| engine/speciation/views.ts:40 | duration | timeout_ms: v.timeout_ms ?? null |
| engine/specific-endpoints.ts:61 | timer | setTimeout(()=>control.abort(new Error('TIMEOUT_MODELS')),specificModelsMs()) |
| engine/tool-settings.ts:38 | timer | operationalNumber(entry.name) |
| host/decompose.ts:314 | duration | budget_ms: Math.round(plannerBudgetMs) |
| host/decompose.ts:341 | timer | operationalNumber("KONO_HOST_PLAN_MINIMUM_MS") |
| host/decompose.ts:344 | timer | operationalNumber("KONO_HOST_PLAN_MINIMUM_MS") |
| host/decompose.ts:373 | duration | deadlineMs: budget |
| host/execute/plan.ts:22 | duration | chunk_ms: options.chunkMs |
| host/execute/plan.ts:77 | duration | timeoutMs = Math.min(limits.maxToolMs, options.chunkMs) |
| host/execute/plan.ts:204 | duration | deadlineMs: options.chunkMs |
| host/execute/plan.ts:416 | duration | deadlineMs: options.synthMs |
| host/execute/plan.ts:498 | duration | deadlineMs: options.synthMs |
| host/host.ts:91 | timer | setTimeout( () => master.abort(new Error('BUDGET_EXCEEDED: ${draft.budgetMs}ms')), Math.max(1, draft.budgetMs), ) |
| host/intake.ts:52 | timer | operationalNumber('KONO_HOST_${mode.toUpperCase()}_BUDGET_MS') |
| host/intake.ts:248 | timer | operationalNumber("KONO_HOST_CHUNK_MS") |
| host/intake.ts:248 | timer | operationalNumber("KONO_HOST_TOOL_MS") |
| host/intake.ts:469 | duration | budget_ms: budgetMs |
| host/support.ts:152 | timer | setTimeout(finish, ms) |
| host/support.ts:217 | timer | setTimeout( () => ctrl.abort(new Error('DEADLINE: ${label} exceeded ${Math.round(ms)}ms')), Math.max(1, ms), ) |
| host/support.ts:237 | duration | timeout = new Promise<{ v: T \| undefined }>((resolve) => { timer = setTimeout(() => resolve({ v: undefined }), Math.max(1, ms)); }) |
| host/support.ts:238 | timer | setTimeout(() => resolve({ v: undefined }), Math.max(1, ms)) |
| hydrate.ts:1 | root-duration | import { operationalNumber } from "./engine/operational-settings.ts"; |
| hydrate.ts:22 | root-duration | if (Date.now() - l1LastHydrated >= operationalNumber("KONO_L1_REFRESH_MS")) refresh().catch((e) => console.error("L1 refresh:", e)); |
| hydrate.ts:79 | root-duration | if (Date.now() - toolSkillsHydratedAt >= operationalNumber("KONO_SKILL_REFRESH_MS")) refresh().catch((e) => console.error("tool skill refresh:", e)); |
| hydrate.ts:127 | root-duration | if (Date.now() - learnHydratedAt >= operationalNumber("KONO_LEARNING_REFRESH_MS")) refresh().catch((e) => console.error("learning refresh:", e)); |
| hydrate.ts:135 | root-duration | if (now - kappaCache.at < operationalNumber("KONO_LEARNING_REFRESH_MS")) return kappaCache.value; |
| hydrate.ts:192 | root-duration | if (force \|\| Date.now() - forgedHydratedAt >= operationalNumber("KONO_FORGED_REFRESH_MS")) return refresh(); |
| kv-store.ts:1 | root-duration | import { operationalNumber } from "./engine/operational-settings.ts"; |
| kv-store.ts:114 | root-duration | const RETRY_DELAYS_MS = [100, 300, 700, 1500]; |
| kv-store.ts:122 | root-duration | const v = Number(Deno.env.get("KONO_KV_OP_TIMEOUT_MS")); |
| kv-store.ts:144 | root-duration | for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) { |
| kv-store.ts:153 | root-duration | if (attempt < RETRY_DELAYS_MS.length) { |
| kv-store.ts:154 | root-duration | await new Promise((r) => setTimeout(r, operationalNumber('KONO_SQL_RETRY${attempt + 1}_MS'))); |
| main.ts:185 | root-duration | const rssGuard = setInterval(() => { |
| main.ts:211 | root-duration | if (typeof Deno.cron === "function") { |
| main.ts:212 | root-duration | Deno.cron("canary-probe", "0 */4 * * *", async () => { |
| main.ts:216 | root-duration | Deno.cron("tail-resurrection", "0 */6 * * *", async () => { |
| main.ts:220 | root-duration | Deno.cron("tool-evolution", "0 */6 * * *", async () => { |
| routes/agent-run/route.ts:201 | timer | setInterval(() => send(": hb\n\n"), operationalNumber("KONO_AGENT_HEARTBEAT_MS")) |
| routes/agent-run/route.ts:201 | timer | operationalNumber("KONO_AGENT_HEARTBEAT_MS") |
| routes/chat-learning.ts:69 | timer | operationalNumber("KONO_DECISION_RETENTION_MS") |
| routes/chat.ts:102 | duration | slo_ms: r.sloMs ?? null |
| routes/chat.ts:102 | duration | slo_remaining_ms: r.sloRemainingMs ?? null |
| routes/chat.ts:103 | duration | phase_elapsed_ms: r.phaseStartedAt !== undefined ? Math.round(now - r.phaseStartedAt) : null |
| routes/chat.ts:105 | duration | elapsed_ago_ms: Math.round(now - r.lastFailure.at) |
| routes/chat.ts:106 | duration | wait_ms: r.benchRetry.waitMs |
| routes/chat.ts:106 | duration | elapsed_ago_ms: Math.round(now - r.benchRetry.at) |
| routes/chat.ts:109 | duration | global_remaining_ms: Math.round(lifetime.remainingMs) |
| routes/chat/ask-user-gate.ts:46 | duration | QUESTION_RECORD_TTL_MS = 7 * 24 * 60 * 60_000 |
| routes/chat/ask-user-gate.ts:251 | duration | pollMs = Math.max(5, Math.min(2_000, opts.pollMs ?? 500)) |
| routes/chat/ask-user-gate.ts:271 | timer | setTimeout(resolve, Math.min(pollMs, Math.max(5, remaining))) |
| routes/chat/buffered.ts:345 | duration | ttft_ms: res.ttftMs |
| routes/chat/buffered.ts:346 | duration | total_ms: res.totalMs |
| routes/chat/buffered.ts:383 | duration | observed_ttft_ms: res.ttftMs |
| routes/chat/buffered.ts:384 | duration | observed_total_ms: res.totalMs |
| routes/chat/checkpoint-resume.ts:165 | timer | setTimeout(() => resolve(null), ms) |
| routes/chat/checkpoint-store.ts:11 | duration | RUN_CHECKPOINT_TTL_MS = 7 * 86_400_000 |
| routes/chat/checkpoint.ts:63 | duration | RUN_CHECKPOINT_MIN_INTERVAL_MS = 5_000 |
| routes/chat/dispatch.ts:188 | duration | elapsed_ms: Math.round(performance.now() - t0) |
| routes/chat/dispatch.ts:188 | duration | slo_ms: sloMs |
| routes/chat/dispatch.ts:197 | duration | slo_ms: sloMs |
| routes/chat/dispatch.ts:197 | duration | admit_ms: cfg.admitMs |
| routes/chat/dispatch.ts:197 | duration | widen_ms: cfg.widenMs |
| routes/chat/dispatch.ts:247 | duration | BENCH_RESET_WAITS_MS = benchResetWaitsMs() |
| routes/chat/dispatch.ts:273 | duration | waitMs = BENCH_RESET_WAITS_MS[attempt] |
| routes/chat/dispatch.ts:286 | duration | wait_ms: waitMs |
| routes/chat/dispatch.ts:295 | timer | setTimeout(done, waitMs) |
| routes/chat/idle.ts:19 | duration | HEARTBEAT_MS = 5_000 |
| routes/chat/idle.ts:20 | timer | operationalNumber("KONO_ROUTING_HEARTBEAT_MS") |
| routes/chat/idle.ts:40 | duration | timeout = reason.includes("TIMEOUT") |
| routes/chat/idle.ts:368 | timer | operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS") |
| routes/chat/idle.ts:375 | timer | operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS") |
| routes/chat/idle.ts:381 | duration | poll = () => Promise.race([next, new Promise<null>((res) => quiet = setTimeout(() => res(null), telemetry ? Math.min(idle, Math.max(1, nextStatusAt - performance.now())) : idle))]) |
| routes/chat/idle.ts:381 | timer | setTimeout(() => res(null), telemetry ? Math.min(idle, Math.max(1, nextStatusAt - performance.now())) : idle) |
| routes/chat/idle.ts:383 | timer | operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS") |
| routes/chat/idle.ts:453 | timer | setTimeout(() => res(undefined), idle) |
| routes/chat/idle.ts:477 | timer | setInterval(() => send(" ", true), idle) |
| routes/chat/lifetime.ts:41 | duration | CHAT_DEADLINE_FLOOR_MS = 300_000 |
| routes/chat/lifetime.ts:135 | timer | setTimeout(() => { if (this.disposed \|\| this.signal.aborted \|\| this.usableOutput) return; this.abort(this.noUsableOutputError()); }, this.hardBoundMsValue) |
| routes/chat/lifetime.ts:144 | timer | setTimeout(() => { if (this.disposed \|\| this.signal.aborted) return; this.abort(this.budgetExhaustedError()); }, this.remainingMs) |
| routes/chat/lifetime.ts:195 | timer | setTimeout(() => { resolve(null); local.abort(new Error("PREFLIGHT_LIMIT")); }, ms) |
| routes/chat/patch-gate.ts:47 | duration | PATCH_DECISION_TTL_MS = 7 * 24 * 60 * 60_000 |
| routes/chat/patch-gate.ts:214 | duration | timeoutMs = opts.timeoutMs ?? patchDecisionMs() |
| routes/chat/patch-gate.ts:215 | duration | pollMs = Math.max(5, Math.min(2_000, opts.pollMs ?? 500)) |
| routes/chat/patch-gate.ts:234 | timer | setTimeout(resolve, slice) |
| routes/chat/question-endpoints.ts:25 | duration | timeout_ms: r.expiresAt > 0 ? Math.max(0, r.expiresAt - Date.now()) : 0 |
| routes/chat/resume-guard.ts:27 | duration | RESUME_STEP_TIMEOUT_MS = 10_000 |
| routes/chat/resume-guard.ts:34 | timer | setTimeout( () => reject(new Error('resume step "${label}" timed out after ${RESUME_STEP_TIMEOUT_MS}ms (checkpoint store slow or unreachable)')), RESUME_STEP_TIMEOUT_MS, ) |
| routes/chat/resume-guard.ts:49 | duration | retry_after_sec: 5 |
| routes/chat/resume-guard.ts:140 | timer | setTimeout(resolve, timeoutMs) |
| routes/chat/runs.ts:309 | duration | retry_after_sec: 5 |
| routes/chat/runs.ts:352 | duration | retry_after_sec: 15 |
| routes/chat/runs.ts:478 | duration | retry_after_sec: Number(innerRetryAfter) \|\| 30 |
| routes/chat/setup.ts:232 | duration | deadlineMs: Date.now() + preflightSpecialistMs() |
| routes/chat/specific.ts:23 | timer | setTimeout(()=>control.abort(new Error('Specific endpoint first-token budget exceeded.')),specificAttemptMs()) |
| routes/chat/stream-tools.ts:147 | duration | timeout_ms: patchDecisionMs() |
| routes/chat/stream-tools.ts:247 | duration | timeout_ms: record.expiresAt > 0 ? Math.max(0, record.expiresAt - Date.now()) : 0 |
| routes/chat/stream.ts:130 | timer | setTimeout(() => res(undefined), routingHeartbeatMs()) |
| routes/chat/stream.ts:156 | duration | ttft_ms: up.ttftMs |
| routes/chat/stream.ts:422 | duration | ttft_ms: up.ttftMs |
| routes/chat/stream.ts:423 | duration | total_ms: totalMs |
| routes/chat/tool-display.ts:8 | timer | operationalNumber("KONO_CHAT_TOOL_ROUND_CHARS") |
| routes/chat/tool-display.ts:9 | timer | operationalNumber("KONO_CHAT_TOOL_RESULT_CHARS") |
| routes/chat/tool-display.ts:10 | timer | operationalNumber("KONO_CHAT_ASSISTANT_INTERIM_CHARS") |
| routes/conversations.ts:31 | duration | MAX_SAVED_SKEW_MS = 5 * 60_000 |
| routes/dispatch/degraded.ts:72 | duration | retry_after_sec: f.retryAfterSec |
| routes/dispatch/guard.ts:113 | timer | operationalNumber("KONO_TOOL_SWEEP_MIN") |
| routes/dispatch/guard.ts:254 | timer | operationalNumber("KONO_CHAT_REPEAT_READ_ROUNDS") |
| routes/dispatch/guard.ts:259 | timer | operationalNumber("KONO_TOOL_IDLE_ROUNDS") |
| routes/dispatch/hedge.ts:76 | timer | operationalNumber("KONO_PROVIDER_COOL_MS") |
| routes/dispatch/hedge.ts:252 | timer | setTimeout(() => ctrl.abort(new Error('TIMEOUT_FIRST_TOKEN: ${killMs}ms')), killMs) |
| routes/dispatch/hedge.ts:270 | duration | hedge_ms: Math.round(hedgeDelay) |
| routes/dispatch/hedge.ts:271 | duration | kill_ms: Math.round(killMs) |
| routes/dispatch/hedge.ts:287 | duration | ttft_ms: up.ttftMs |
| routes/dispatch/hedge.ts:301 | duration | ttft_ms: up.ttftMs |
| routes/dispatch/hedge.ts:382 | timer | setTimeout(launch, hooks?.admissionWindow ? Math.min(hedgeDelay, 250) : hedgeDelay) |
| routes/feedback.ts:8 | duration | FEEDBACK_TTL_MS = 24 * 3_600_000 |
| routes/feedback.ts:35 | timer | operationalNumber("KONO_FEEDBACK_MAX_AGE_MS") |
| routes/feedback.ts:68 | timer | operationalNumber("KONO_DECISION_RETENTION_MS") |
| routes/images.ts:15 | duration | IMAGE_BLOCK_MS = 24 * 3600 * 1000 |
| routes/images.ts:34 | timer | AbortSignal.timeout(operationalNumber("KONO_IMAGE_OPENAI_MS")) |
| routes/images.ts:34 | timer | operationalNumber("KONO_IMAGE_OPENAI_MS") |
| routes/images.ts:84 | timer | AbortSignal.timeout(operationalNumber("KONO_IMAGE_POLLINATIONS_MS")) |
| routes/images.ts:84 | timer | operationalNumber("KONO_IMAGE_POLLINATIONS_MS") |
| routes/images.ts:109 | timer | operationalNumber("KONO_IMAGE_HORDE_BUDGET_MS") |
| routes/images.ts:119 | timer | AbortSignal.timeout(operationalNumber("KONO_IMAGE_JOB_SUBMIT_MS")) |
| routes/images.ts:119 | timer | operationalNumber("KONO_IMAGE_JOB_SUBMIT_MS") |
| routes/images.ts:125 | duration | deadline = Date.now() + budgetMs |
| routes/images.ts:127 | timer | setTimeout(r, operationalNumber("KONO_IMAGE_RETRY_WAIT_MS")) |
| routes/images.ts:127 | timer | operationalNumber("KONO_IMAGE_RETRY_WAIT_MS") |
| routes/images.ts:129 | timer | AbortSignal.timeout(operationalNumber("KONO_IMAGE_JOB_STATUS_MS")) |
| routes/images.ts:129 | timer | operationalNumber("KONO_IMAGE_JOB_STATUS_MS") |
| routes/images.ts:135 | timer | AbortSignal.timeout(operationalNumber("KONO_IMAGE_JOB_STATUS_MS")) |
| routes/images.ts:135 | timer | operationalNumber("KONO_IMAGE_JOB_STATUS_MS") |
| routes/images.ts:221 | duration | DEADLINE_MS = operationalNumber("KONO_IMAGE_TOTAL_MS") |
| routes/images.ts:221 | timer | operationalNumber("KONO_IMAGE_TOTAL_MS") |
| routes/images.ts:222 | duration | deadline = Date.now() + DEADLINE_MS |
| routes/images.ts:256 | timer | setTimeout(r, operationalNumber("KONO_IMAGE_SWEEP_WAIT_MS")) |
| routes/images.ts:256 | timer | operationalNumber("KONO_IMAGE_SWEEP_WAIT_MS") |
| routes/images.ts:270 | timer | AbortSignal.timeout(operationalNumber("KONO_IMAGE_DOWNLOAD_MS")) |
| routes/images.ts:270 | timer | operationalNumber("KONO_IMAGE_DOWNLOAD_MS") |
| routes/protocols/a2a.ts:31 | timer | operationalNumber("KONO_PROTOCOL_RETENTION_MS") |
| routes/protocols/a2a.ts:232 | duration | deadline = Date.now() + 600_000 |
| routes/protocols/a2a.ts:234 | timer | setTimeout(r, operationalNumber("KONO_PROTOCOL_TASK_POLL_MS")) |
| routes/protocols/a2a.ts:234 | timer | operationalNumber("KONO_PROTOCOL_TASK_POLL_MS") |
| routes/protocols/responses.ts:103 | timer | operationalNumber("KONO_PROTOCOL_RETENTION_MS") |
| routes/protocols/responses.ts:178 | timer | operationalNumber("KONO_PROTOCOL_RETENTION_MS") |
| routes/protocols/shared.ts:11 | duration | DAY_MS = 86_400_000 |
| routes/provider-scoreboard.ts:32 | duration | ttft_ewma_ms: Math.round(r.ewma_ttft_ms \|\| 0) |
| routes/rag.ts:218 | timer | AbortSignal.timeout(30 * 60_000) |
| routes/rag.ts:220 | duration | deadlineMs: 30 * 60_000 |
| routes/rag.ts:430 | timer | AbortSignal.timeout(120_000) |
| routes/rag.ts:432 | duration | deadlineMs: 120_000 |
| routes/specific-endpoints.ts:41 | timer | AbortSignal.timeout(specificProbeMs()) |
| routes/tool-source.ts:51 | duration | timeout_ms: def.timeout_ms ?? null |
| routes/tool-source.ts:103 | duration | timeout_ms: def.timeout_ms |
| routes/tools.ts:37 | duration | TOOL_TIMEOUT_MAX_MS = 30_000 |
| routes/tools.ts:230 | duration | timeoutMs = requestedTimeout === undefined ? undefined : Math.round(clampNum(requestedTimeout, 50, TOOL_TIMEOUT_MAX_MS)) |
| routes/tools.ts:277 | duration | timeout_ms: timeoutMs ?? null |
| routes/traces.ts:44 | timer | setInterval(() => send(": hb\n\n"), operationalNumber("KONO_TRACE_HEARTBEAT_MS")) |
| routes/traces.ts:44 | timer | operationalNumber("KONO_TRACE_HEARTBEAT_MS") |
| state.ts:204 | root-duration | export const DECISION_TTL_MS = 7 * 86_400_000; |
| tool-plane/disabled.ts:36 | duration | DISABLED_TTL_MS = 30_000 |
| tool-plane/execute.ts:194 | timer | operationalNumber("KONO_TOOL_RESULT_BYTES") |
| tool-plane/execute.ts:304 | duration | timeoutMs = toolTimeoutMs(tool.name, options.timeoutMs, { dynamic: tool.dynamic, declaredMs: tool.timeoutMs }) |
| tool-plane/execute.ts:309 | timer | setTimeout(() => ctrl.abort(new Error("TOOL_TIMEOUT")), timeoutMs) |
| tool-plane/execute.ts:313 | duration | deadlineMs: performance.now() + timeoutMs |
| tool-plane/execute.ts:321 | duration | deadline = new Promise<never>((_resolve, reject) => { const abort = () => reject(ctrl.signal.reason ?? new Error("TOOL_TIMEOUT")); ctrl.signal.addEventListener("abort", abort, { once: true }); if (ctrl.signal.aborted) abort(); }) |
| tool-plane/execute.ts:456 | timer | operationalNumber("KONO_TOOL_PARALLEL_MAX") |
| tool-plane/skills.ts:96 | duration | mu_log_ms: Math.log(2) |
| tool-plane/skills.ts:97 | duration | var_log_ms: 0.9 |
| tool-plane/skills.ts:135 | duration | mu_log_ms: posterior.mu |
| tool-plane/skills.ts:136 | duration | var_log_ms: posterior.variance |
| toolbox/clipboard.ts:45 | duration | ttl_seconds: { type: "number", minimum: 0, maximum: 2_592_000, default: 0, description: "0 = never expires. Fractional seconds are allowed.", } |
| toolbox/clipboard.ts:136 | duration | ttl = Math.max(0, Math.min(2_592_000, Number(args.ttl_seconds ?? 0))) * 1000 |
| toolbox/code_index.ts:39 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:50 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:61 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:78 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:89 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:100 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:111 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:128 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:143 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:153 | duration | timeoutMs: 60_000 |
| toolbox/code_index.ts:161 | duration | timeoutMs: 60_000 |
| toolbox/compute/text.ts:306 | duration | reading_time_seconds: Math.round((words.length / 230) * 60) |
| toolbox/compute/time-tool.ts:37 | duration | epoch_ms: ms |
| toolbox/compute/time.ts:5 | duration | UNIT_MS: Record<string, number> = { ms: 1, msec: 1, millisecond: 1, milliseconds: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000, h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: 86_400_000, day: 86_400_000, days: 86_400_000, w: 604_800_000, week: 604_800_000, weeks: 604_800_000, mo: 2_592_000_000, month: 2_592_000_000, months: 2_592_000_000, y: 31_536_000_000, yr: 31_536_000_000, year: 31_536_000_000, years: 31_536_000_000, } |
| toolbox/context-rag.ts:28 | duration | CACHE_TTL_MS = 3_600_000 |
| toolbox/context-rag.ts:210 | duration | took_ms: Math.max(0, Math.round(performance.now() - started)) |
| toolbox/context-rag.ts:223 | duration | timeoutMs: 30_000 |
| toolbox/context-rag.ts:252 | duration | timeoutMs: 30_000 |
| toolbox/durable-workflow.ts:88 | duration | timeoutMs: 900_000 |
| toolbox/durable-workflow.ts:120 | duration | timeoutMs = Math.max(1, Math.min(operationalNumber("KONO_WORKFLOW_STEP_MS"), Math.floor(ctx.deadlineMs - performance.now()))) |
| toolbox/durable-workflow.ts:120 | timer | operationalNumber("KONO_WORKFLOW_STEP_MS") |
| toolbox/durable-workflow.ts:121 | timer | AbortSignal.timeout(timeoutMs) |
| toolbox/embed-client.ts:64 | duration | POSITIVE_TTL_MS = 5 * 60_000 |
| toolbox/embed-client.ts:195 | timer | AbortSignal.timeout(probeTimeoutMs()) |
| toolbox/embed-client.ts:299 | timer | AbortSignal.timeout(operationalNumber("KONO_EMBED_REQUEST_MS")) |
| toolbox/embed-client.ts:299 | timer | operationalNumber("KONO_EMBED_REQUEST_MS") |
| toolbox/evaluation.ts:57 | duration | timeoutMs: 900_000 |
| toolbox/evaluation.ts:79 | duration | timeoutMs=Math.max(1,Math.min(operationalNumber("KONO_EVALUATION_CASE_MS"),Math.floor(ctx.deadlineMs-performance.now()))) |
| toolbox/evaluation.ts:79 | timer | operationalNumber("KONO_EVALUATION_CASE_MS") |
| toolbox/evaluation.ts:81 | timer | AbortSignal.timeout(timeoutMs) |
| toolbox/files/ast-tools.ts:85 | duration | timeoutMs: 20_000 |
| toolbox/files/ast-tools.ts:175 | duration | timeoutMs: 30_000 |
| toolbox/files/ast-tools.ts:233 | duration | timeoutMs: 30_000 |
| toolbox/files/ast-tools.ts:346 | duration | timeoutMs: 20_000 |
| toolbox/files/checkpoint.ts:34 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:35 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:38 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:148 | duration | timeoutMs: 30_000 |
| toolbox/files/checkpoint.ts:157 | duration | expires_in_seconds: Math.floor(operationalNumber("KONO_CHECKPOINT_RETENTION_MS") / 1000) |
| toolbox/files/checkpoint.ts:157 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:163 | duration | timeoutMs: 20_000 |
| toolbox/files/checkpoint.ts:169 | duration | expires_in_seconds: Math.floor(operationalNumber("KONO_CHECKPOINT_RETENTION_MS") / 1000) |
| toolbox/files/checkpoint.ts:169 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:176 | duration | timeoutMs: 30_000 |
| toolbox/files/checkpoint.ts:194 | duration | timeoutMs: 60_000 |
| toolbox/files/move.ts:15 | duration | timeoutMs: 30_000 |
| toolbox/files/move.ts:63 | duration | timeoutMs: 30_000 |
| toolbox/files/move.ts:97 | duration | timeoutMs: 20_000 |
| toolbox/files/read.ts:24 | duration | timeoutMs: 20_000 |
| toolbox/files/replace.ts:106 | duration | timeoutMs: 30_000 |
| toolbox/files/store.ts:224 | duration | QUICK_CHECK_BUDGET_MS = 5_000 |
| toolbox/files/store.ts:241 | timer | setTimeout(() => resolve(null), budget) |
| toolbox/files/tools.ts:27 | duration | timeoutMs: 30_000 |
| toolbox/files/tools.ts:122 | duration | timeoutMs: 20_000 |
| toolbox/files/tools.ts:154 | duration | timeoutMs: 30_000 |
| toolbox/files/tools.ts:214 | duration | timeoutMs: 30_000 |
| toolbox/files/tools.ts:263 | duration | timeoutMs: 30_000 |
| toolbox/knowledge.ts:55 | duration | timeoutMs: 15_000 |
| toolbox/knowledge.ts:111 | duration | timeoutMs: 15_000 |
| toolbox/knowledge.ts:282 | duration | timeoutMs: 45_000 |
| toolbox/knowledge.ts:322 | duration | timeoutMs: 90_000 |
| toolbox/knowledge.ts:368 | duration | timeoutMs: 15_000 |
| toolbox/neural-embed.ts:77 | timer | setTimeout(() => { if (Date.now() - lastUsedAt >= ms) unloadNeuralEmbed(); else armIdleUnload(); }, ms) |
| toolbox/neural-embed.ts:124 | duration | timeoutMs = Math.max(1000, Number(Deno.env.get("KONO_EMBED_LOCAL_TIMEOUT_MS")) \|\| 60_000) |
| toolbox/neural-embed.ts:142 | timer | setTimeout(() => resolve(null), timeoutMs) |
| toolbox/neural-embed.ts:223 | timer | setTimeout( () => reject(new Error('neural embed inference timed out after ${inferMs}ms')), inferMs, ) |
| toolbox/peers.ts:94 | timer | AbortSignal.timeout(operationalNumber("KONO_PEER_REQUEST_MS")) |
| toolbox/peers.ts:94 | timer | operationalNumber("KONO_PEER_REQUEST_MS") |
| toolbox/peers.ts:141 | timer | AbortSignal.timeout(operationalNumber("KONO_PEER_CLEANUP_MS")) |
| toolbox/peers.ts:141 | timer | operationalNumber("KONO_PEER_CLEANUP_MS") |
| toolbox/peers.ts:152 | duration | timeoutMs: 25000 |
| toolbox/project.ts:151 | duration | age = Math.round((Date.now() - r.at) / 1000) |
| toolbox/project.ts:175 | duration | timeoutMs: 30_000 |
| toolbox/project.ts:201 | duration | timeoutMs: 6_000 |
| toolbox/project.ts:254 | duration | timeoutMs: 20_000 |
| toolbox/project.ts:260 | duration | wait_ms: { type: "integer", minimum: 0, maximum: 15000, default: 5000, description: "Wait up to this long for the browser runner to build and report the current files (0 = request a probe without waiting)." } |
| toolbox/project.ts:275 | duration | wait = Math.max(0, Math.min(15_000, args.wait_ms === undefined ? 5000 : Number(args.wait_ms) \|\| 0)) |
| toolbox/project.ts:281 | duration | deadlineMs: ctx.deadlineMs - 1500 |
| toolbox/rag-backfill-boot.ts:45 | duration | BACKFILL_STALE_MS = 180_000 |
| toolbox/rag-backfill-boot.ts:48 | duration | JOB_DEADLINE_MS = 30 * 60_000 |
| toolbox/rag-backfill-boot.ts:49 | duration | SWEEP_OP_TIMEOUT_MS = 10_000 |
| toolbox/rag-backfill-boot.ts:59 | timer | setTimeout( () => reject(new Error('boot sweep ${label} timed out after ${SWEEP_OP_TIMEOUT_MS}ms')), SWEEP_OP_TIMEOUT_MS, ) |
| toolbox/rag-backfill-boot.ts:148 | timer | AbortSignal.timeout(JOB_DEADLINE_MS) |
| toolbox/rag-backfill-boot.ts:150 | duration | deadlineMs: JOB_DEADLINE_MS |
| toolbox/rag-backfill-boot.ts:324 | duration | delay = Math.max(1_000, result.nextRecheckAt - Date.now()) |
| toolbox/rag-backfill-boot.ts:325 | timer | setTimeout(() => { void sweepOrphanedBackfillJobs({ kv }) .then((next) => scheduleRecheck(next, depth + 1)) .catch((e) => console.error("rag backfill boot sweep recheck failed:", e) ); }, delay) |
| toolbox/rag-backfill-control.ts:198 | duration | DEFAULT_BACKFILL_CHAT_IDLE_MS = 30_000 |
| toolbox/rag-backfill-control.ts:199 | duration | DEFAULT_BACKFILL_YIELD_POLL_MS = 250 |
| toolbox/rag-backfill-control.ts:245 | timer | setTimeout(r, ms) |
| toolbox/rag-backfill-control.ts:246 | duration | pollMs = Math.max(1, Math.floor(opts.pollMs ?? DEFAULT_BACKFILL_YIELD_POLL_MS) \|\| 1) |
| toolbox/rag-backfill-deadline.ts:81 | timer | setTimeout(() => { opAbort.abort(); try { opts?.onTimeout?.(); } catch { // Cleanup hooks never mask the timeout result. } reject(new BackfillDeadlineError(label, Math.round(timeoutMs))); }, timeoutMs) |
| toolbox/rag-backfill-memory.ts:111 | duration | wait = sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))) |
| toolbox/rag-backfill-memory.ts:112 | timer | setTimeout(r, ms) |
| toolbox/rag-backfill-runs.ts:51 | duration | LIST_NEXT_GRACE_MS = 5_000 |
| toolbox/rag-backfill-types.ts:199 | duration | DEFAULT_BACKFILL_READ_TIMEOUT_MS = 30_000 |
| toolbox/rag-backfill-types.ts:200 | duration | DEFAULT_BACKFILL_PROGRESS_INTERVAL_MS = 1_000 |
| toolbox/rag-backfill-types.ts:201 | duration | DEFAULT_BACKFILL_WATCHDOG_MS = 90_000 |
| toolbox/rag-backfill-types.ts:203 | duration | DEFAULT_BACKFILL_HEARTBEAT_MS = 2_000 |
| toolbox/rag-backfill-watchdog.ts:90 | duration | pollMs = Math.max(10, Math.min(250, Math.floor(stallMs / 4))) |
| toolbox/rag-backfill-watchdog.ts:93 | timer | setInterval(() => { if (settled) return; const sig = args.signature(); const now = Date.now(); if (sig !== lastSignature) { lastSignature = sig; lastChangeAt = now; return; } if (now - lastChangeAt >= stallMs) { resolve({ skipped: true, reason: 'watchdog: no progress change for ${stallMs}ms during ${args.label}', }); } }, pollMs) |
| toolbox/rag-backfill.ts:181 | duration | heartbeatMs = Math.max( 50, Math.floor(opts.heartbeatMs ?? DEFAULT_BACKFILL_HEARTBEAT_MS) \|\| DEFAULT_BACKFILL_HEARTBEAT_MS, ) |
| toolbox/rag-backfill.ts:222 | duration | pollMs: opts.yieldPollMs |
| toolbox/rag-backfill.ts:303 | timer | setInterval(() => { if (!heartbeatCtx \|\| heartbeatSaving) return; heartbeatSaving = true; // Freshest source-reported stats win over the placeholder. const stats = lastProgress?.source === heartbeatCtx.source ? lastProgress.stats : heartbeatCtx.stats; runner.progress( heartbeatCtx.source, stats, true, heartbeatCtx.current, ).catch(() => {}).finally(() => { heartbeatSaving = false; }); }, heartbeatMs) |
| toolbox/rag-fusion.ts:117 | duration | ageMs = Math.max(0, now - at) |
| toolbox/rag-ingest.ts:162 | timer | AbortSignal.timeout(30_000) |
| toolbox/rag-ingest.ts:164 | duration | deadlineMs: 30_000 |
| toolbox/rag-ingest.ts:499 | timer | setInterval(() => { void ingester.flush().catch(() => {}); }, Math.max(100, intervalMs)) |
| toolbox/rag-ingest.ts:548 | timer | setTimeout(() => { promptFlushTimer = undefined; void sharedIngesterNow().flush().catch(() => {}); }, 1500) |
| toolbox/rag-ingest.ts:594 | duration | DEFAULT_AUTO_FLUSH_MS = 30_000 |
| toolbox/rag-ingest.ts:599 | timer | setInterval(() => { void sharedIngesterNow().flush().catch(() => {}); }, Math.max(1000, intervalMs)) |
| toolbox/rag-live.ts:358 | duration | DEBOUNCE_MS = 2000 |
| toolbox/rag-live.ts:383 | timer | setTimeout(() => { pendingFiles.delete(key); void indexFileText(capsFor(namespace), namespace, path, text, sha).catch(() => {}); }, DEBOUNCE_MS) |
| toolbox/rag-remote-catchup.ts:54 | duration | PACE_MS = 200 |
| toolbox/rag-remote-catchup.ts:55 | duration | RETRY_MS = 10 * 60_000 |
| toolbox/rag-remote-catchup.ts:69 | timer | setTimeout(r, ms) |
| toolbox/rag-remote-catchup.ts:131 | timer | AbortSignal.timeout(10 * 60_000) |
| toolbox/rag-remote-catchup.ts:132 | duration | deadlineMs: 600_000 |
| toolbox/rag-retrieval.ts:338 | duration | took_ms: Math.max(0, Math.round(performance.now() - started)) |
| toolbox/rag.ts:239 | duration | timeoutMs: 20_000 |
| toolbox/rag.ts:263 | duration | timeoutMs: 60_000 |
| toolbox/rag.ts:582 | duration | took_ms: Math.max(0, Math.round(performance.now() - started)) |
| toolbox/rag.ts:678 | duration | took_ms: Math.max(0, Math.round(performance.now() - started)) |
| toolbox/semantic.ts:46 | timer | setTimeout(() => { libText.clear(); libFiles.clear(); libsP = null; }, 60_000) |
| toolbox/skills.ts:16 | timer | operationalNumber("KONO_SKILL_OBSERVATION_RETENTION_MS") |
| toolbox/skills.ts:22 | duration | timeoutMs: 120_000 |
| toolbox/skills.ts:77 | duration | timeoutMs: 120_000 |
| toolbox/skills.ts:86 | duration | timeoutMs: 120_000 |
| toolbox/skills.ts:96 | duration | timeoutMs: 120_000 |
| toolbox/specialist.ts:13 | duration | timeoutMs: 180_000 |
| toolbox/store.ts:578 | timer | operationalNumber("KONO_STORE_CACHE_MS") |
| toolbox/task-board.ts:140 | timer | setTimeout(r, 15) |
| toolbox/task.ts:38 | duration | timeoutMs: 120_000 |
| toolbox/task.ts:115 | duration | timeout_ms: { type: "integer", minimum: 1000, maximum: 900000, default: 120000, description: "Execution deadline for this call (default 120000)." } |
| toolbox/team.ts:115 | duration | timeoutMs: 900_000 |
| toolbox/team.ts:170 | timer | operationalNumber("KONO_TEAM_AGENT_MS") |
| toolbox/team.ts:171 | duration | timeout = AbortSignal.timeout(ms) |
| toolbox/team.ts:171 | timer | AbortSignal.timeout(ms) |
| toolbox/team.ts:174 | duration | timeoutMs: ms |
| toolbox/testing/cases.ts:27 | timer | operationalNumber("KONO_RUNNER_FRESH_MS") |
| toolbox/testing/probe.ts:19 | timer | operationalNumber("KONO_PROBE_RETENTION_MS") |
| toolbox/testing/probe.ts:26 | timer | operationalNumber("KONO_PROBE_MAX_AGE_MS") |
| toolbox/testing/probe.ts:55 | timer | setTimeout(r, operationalNumber("KONO_PROBE_RESULT_POLL_MS")) |
| toolbox/testing/probe.ts:55 | timer | operationalNumber("KONO_PROBE_RESULT_POLL_MS") |
| toolbox/testing/probe.ts:59 | timer | operationalNumber("KONO_PROBE_NUDGE_MS") |
| toolbox/testing/probe.ts:60 | timer | operationalNumber("KONO_PROBE_HEARTBEAT_CHECK_MS") |
| toolbox/testing/tools.ts:20 | duration | timeoutMs: 75_000 |
| toolbox/testing/tools.ts:31 | duration | timeout_ms: { type: "integer", minimum: 5000, maximum: 60000, default: 30000 } |
| toolbox/testing/tools.ts:42 | duration | timeout = Math.max(5000, Math.min(60000, Number(args.timeout_ms ?? 30000))) |
| toolbox/testing/tools.ts:43 | duration | timeout_ms: timeout |
| toolbox/testing/tools.ts:46 | timer | operationalNumber("KONO_RUNNER_PICKUP_GRACE_MS") |
| toolbox/testing/tools.ts:47 | duration | deadline = Math.min(ctx.deadlineMs - 1000, startedAt + timeout + 4000) |
| toolbox/testing/tools.ts:50 | timer | setTimeout(r, operationalNumber("KONO_TEST_RESULT_POLL_MS")) |
| toolbox/testing/tools.ts:50 | timer | operationalNumber("KONO_TEST_RESULT_POLL_MS") |
| toolbox/testing/tools.ts:73 | duration | timeoutMs: 30_000 |
| toolbox/testing/tools.ts:81 | duration | wait_ms: { type: "integer", minimum: 0, maximum: 25000, description: "take only: hold the call this long waiting for a job to appear." } |
| toolbox/testing/tools.ts:92 | duration | waitMs = Math.max(0, Math.min(25_000, Number(args.wait_ms ?? 0))) |
| toolbox/testing/tools.ts:106 | timer | setTimeout(r, operationalNumber("KONO_RUNNER_TAKE_POLL_MS")) |
| toolbox/testing/tools.ts:106 | timer | operationalNumber("KONO_RUNNER_TAKE_POLL_MS") |
| toolbox/vector.ts:47 | duration | timeoutMs: 25_000 |
| toolbox/web/fetch.ts:31 | duration | timeout = AbortSignal.timeout(Math.max(250, timeoutMs)) |
| toolbox/web/fetch.ts:31 | timer | AbortSignal.timeout(Math.max(250, timeoutMs)) |
| toolbox/web/fetch.ts:89 | duration | timeoutMs = opts.timeoutMs ?? operationalNumber("KONO_WEB_REQUEST_MS") |
| toolbox/web/fetch.ts:89 | timer | operationalNumber("KONO_WEB_REQUEST_MS") |
| toolbox/web/fetch.ts:93 | timer | operationalNumber("KONO_WEB_CACHE_MS") |
| toolbox/web/search.ts:59 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:59 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:74 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:74 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:88 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:88 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:103 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FALLBACK_MS") |
| toolbox/web/search.ts:103 | timer | operationalNumber("KONO_WEB_SEARCH_FALLBACK_MS") |
| toolbox/web/search.ts:118 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:118 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:138 | duration | ENGINE_MIN_GAP_MS = 350 |
| toolbox/web/search.ts:158 | duration | wait = s.lastAt + ENGINE_MIN_GAP_MS - Date.now() |
| toolbox/web/search.ts:159 | timer | setTimeout(r, wait) |
| toolbox/web/ssrf.ts:8 | duration | DEFAULT_CACHE_MS = 15 * 60_000 |
| toolbox/web/tools.ts:23 | duration | timeoutMs: 30_000 |
| toolbox/web/tools.ts:155 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/tools.ts:155 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/tools.ts:185 | duration | engine_cooldowns_ms: engineCooldowns() |
| toolbox/web/tools.ts:198 | duration | timeoutMs: 30_000 |
| toolbox/web/tools.ts:216 | duration | cache_seconds: { type: "integer", minimum: 0, maximum: 86_400, default: 900, } |
| toolbox/web/tools.ts:232 | duration | timeoutMs: operationalNumber("KONO_WEB_REQUEST_MS") |
| toolbox/web/tools.ts:232 | timer | operationalNumber("KONO_WEB_REQUEST_MS") |
| toolbox/web/tools.ts:320 | duration | timeoutMs: 30_000 |
| toolbox/web/tools.ts:343 | duration | timeout_ms: { type: "integer", minimum: 500, maximum: 30_000, default: 20_000, } |
| toolbox/web/tools.ts:390 | duration | timeoutMs: Number(args.timeout_ms ?? 20_000) |
| toolbox/workflow.ts:41 | duration | timeoutMs: 900_000 |
| toolbox/workflow.ts:98 | duration | timeoutMs = Math.max(1, Math.min(operationalNumber("KONO_WORKFLOW_STEP_MS"), Math.floor(ctx.deadlineMs - performance.now()))) |
| toolbox/workflow.ts:98 | timer | operationalNumber("KONO_WORKFLOW_STEP_MS") |
| toolbox/workflow.ts:99 | timer | AbortSignal.timeout(timeoutMs) |
| toolbox/workflow.ts:133 | duration | timeoutMs: 30000 |
| toolbox/workflow.ts:145 | duration | age = typeof run.updated === "number" && Number.isFinite(run.updated) ? Date.now() - run.updated : null |
| toolbox/workflow.ts:146 | timer | operationalNumber("KONO_WORKFLOW_STALE_MS") |
| toolbox/workflow.ts:147 | duration | last_update_age_ms: age === null \|\| age < 0 ? null : age |
| toolbox/workflow.ts:147 | duration | stale_after_ms: operationalNumber("KONO_WORKFLOW_STALE_MS") |
| toolbox/workflow.ts:147 | timer | operationalNumber("KONO_WORKFLOW_STALE_MS") |
| toolbox/workspace-semantic.ts:11 | duration | timeoutMs: 60000 |
| ui/boost-profiles.js:38 | timer | setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_boost_profiles_1') ?? 1000)) |
| ui/boot.js:4 | timer | setTimeout(() => { if (wsp.open && wspSupported()) wspShow(true); else { wsp.open = false; globalThis.wspKit?.boot?.(); } }, 0) |
| ui/boot.js:12 | timer | setInterval(() => { if (!document.hidden) ping().catch(() => {}); }, (globalThis.konoTiming?.('timing_boot_1') ?? 60_000)) |
| ui/chat-complete.js:122 | timer | setInterval(() => { if (!live() \|\| !k.live) { clearInterval(activityTimer); return; } if (!isActiveConv(cs)) return; const node = el.querySelector('.chat-activity'); if (node) node.textContent = chatActivityText(activity, performance.now()); }, (globalThis.konoTiming?.('timing_chat_complete_1') ?? 1000)) |
| ui/chat-complete.js:151 | timer | setTimeout(ok, ms) |
| ui/chat-complete.js:186 | duration | waitMs = Math.max(floorMs, Math.min(30000, 2000 * 2 ** sendTries + Math.random() * 500)) |
| ui/chat-complete.js:213 | duration | waitMs = edge429 ? Math.max(90000, Math.min(180000, (Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0))) : Math.min(45000, Math.max(Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0, 2000 * 2 ** sendTries + Math.random() * 500)) |
| ui/chat-complete.js:394 | duration | timeout_ms: 0 |
| ui/chat-complete.js:458 | timer | setTimeout(r, globalThis.konoTiming?.('timing_turn_probe_cap') ?? 45000) |
| ui/chat-complete.js:468 | duration | timeoutMs: 300000 |
| ui/chat-context.js:126 | timer | setInterval(() => { if (document.hidden) return; const el = document.querySelector("#ctx-panel"); if (el && !el.hidden) render(); else { const btn = document.querySelector("#ctx-btn"); const t = btn?.querySelector(".ctx-btn-t"); if (t) { let total = 0; try { for (const s of segments()) total += s.tokens; } catch { /* not ready */ } t.textContent = 'context ~${kfmt(total)}t'; } } }, 1500) |
| ui/chat-deadlines.js:5 | duration | age = Math.max(0, now - snapshot.at) |
| ui/chat-deadlines.js:46 | duration | age = snapshot && Number.isFinite(snapshot.at) ? Math.max(0, now - snapshot.at) : 0 |
| ui/chat-parallel.js:68 | timer | setInterval(() => { if (isLive() && isActiveConv(cs)) renderParJobs(jobs); }, (globalThis.konoTiming?.('timing_chat_parallel_1') ?? 500)) |
| ui/chat-patch-gate.js:47 | duration | timeoutMs: frame.timeout_ms ?? 0 |
| ui/chat-persistence.js:282 | duration | waitMs = globalThis.konoBreaker?.waitMs() ?? 0 |
| ui/chat-persistence.js:322 | timer | setTimeout(() => { q.timer = 0; const next = q.pending; q.pending = null; if (next) putConv(next, false, session); }, ms) |
| ui/chat-persistence.js:352 | timer | setTimeout(() => putConv(copy, false, sess), (globalThis.konoTiming?.('timing_chat_persistence_1') ?? 2000)) |
| ui/chat-queue-tasks.js:12 | duration | QUEUE_TASK_BATCH_MS = 2000 |
| ui/chat-queue-tasks.js:269 | timer | setTimeout(() => { cs._queueTaskTimer = null; flushQueuedTasks(cs).catch(() => {}); }, QUEUE_TASK_BATCH_MS) |
| ui/chat-render.js:362 | duration | timeout: "The upstream request timed out" |
| ui/chat-resume.js:10 | duration | KONO_RESUME_BACKOFF_MS = [0, 500, 1000, 2000, 5000] |
| ui/chat-resume.js:11 | duration | KONO_RESUME_WINDOW_MS = 5 * 60 * 1000 |
| ui/chat-resume.js:114 | duration | wait = async (ms) => { if (sleep) return sleep(ms); return new Promise((ok, no) => { const id = setTimeout(ok, ms); signal?.addEventListener("abort", () => { clearTimeout(id); no(signal.reason); }, { once: true }); }); } |
| ui/chat-resume.js:117 | timer | setTimeout(ok, ms) |
| ui/chat-resume.js:172 | duration | waitMs = Math.max(sendFloor, cause === "claimed" ? claimedWait : cause === "rate-limit" ? Math.max(60000, konoResumeBackoffMs(attempt - 1, retryAfterSec, rand)) // edge 429: hard backoff : konoResumeBackoffMs(attempt - 1, retryAfterSec, rand)) |
| ui/chat-simplify.js:14 | duration | INTERVAL_MS = 10000 |
| ui/chat-simplify.js:70 | duration | cooldown = new Map() |
| ui/chat-simplify.js:151 | timer | setInterval(tick, INTERVAL_MS) |
| ui/circuit-breaker.js:26 | duration | COOLDOWN_MS = [5000, 10000, 20000, 40000, 60000, 90000] |
| ui/circuit-breaker.js:27 | duration | PROBE_LEASE_MS = 20000 |
| ui/circuit-breaker.js:38 | duration | cooldown = COOLDOWN_MS[Math.min(failures - 1, COOLDOWN_MS.length - 1)] |
| ui/circuit-breaker.js:59 | duration | waitMs: openUntil - t |
| ui/circuit-breaker.js:61 | duration | waitMs: probeUntil - t |
| ui/circuit-breaker.js:68 | duration | waitMs = () => Math.max(0, openUntil - now()) |
| ui/circuit-breaker.js:69 | duration | waitMs: waitMs() |
| ui/cli-context.js:71 | timer | setInterval(() => { if (!document.hidden) { view++; draw(); } }, 8000) |
| ui/cli-context.js:72 | timer | setInterval(draw, 900) |
| ui/cli-hud.js:59 | timer | setInterval(() => { if (!paused && !document.hidden) { idx++; paint(); } }, 4000) |
| ui/cli-hud.js:60 | timer | setInterval(() => { if (!document.hidden) refresh(); }, 30000) |
| ui/cli-infobar.js:28 | timer | setInterval(paint, 3000) |
| ui/cli-infobar.js:29 | timer | setInterval(() => { if (!document.hidden) refresh(); }, 20000) |
| ui/cli-meta.js:20 | timer | setInterval(() => { if (!document.hidden) health(); }, 20000) |
| ui/cli-meta.js:24 | timer | setInterval(() => { document.querySelectorAll("#thread .is-err").forEach((e) => e.classList.add("anomaly-glow")); }, 2500) |
| ui/cli-meta.js:153 | timer | setInterval(() => { if (!document.hidden) paint(); }, 500) |
| ui/cli-meta.js:155 | timer | setInterval(() => document.querySelectorAll("#thread .msg .body").forEach((b) => { if (!(b.textContent \|\| "").trim()) b.style.display = "none"; }), 1000) |
| ui/cli-meta.js:177 | timer | setInterval(() => document.querySelectorAll("small,span,div").forEach((el) => { // Only the chat subtitle. This used to also match /endpoints$/, // which hid the #conn label ("host · N endpoints") every 800ms // and left the connection button as a bare, unexplained dot. if (/^Your conversation workspace$/.test((el.textContent\|\|"").trim()) && el.children.length===0) el.style.display = "none"; }), 800) |
| ui/cli-meta.js:184 | timer | setInterval(() => document.querySelectorAll("body *").forEach((el) => { if (/Saving status/.test(el.textContent\|\|"") && el.children.length < 3) el.style.display = "none"; }), 500) |
| ui/cli-meta.js:188 | timer | setInterval(() => { const seen = new Set(); document.querySelectorAll("#wsp button").forEach((b) => { const t = (b.textContent\|\|"").trim(); if ((t === "Code" \|\| t === "Preview") && !b.querySelector("svg")) b.style.display = "none"; }); }, 800) |
| ui/cli-meta.js:195 | timer | setInterval(() => document.querySelectorAll("details,div").forEach((el) => { if (/Pixel diagnostics/.test(el.textContent\|\|"") && el.children.length < 5) el.style.display = "none"; }), 800) |
| ui/cli-meta.js:198 | timer | setInterval(() => document.querySelectorAll("#wsp button").forEach((b) => { if ((b.textContent\|\|"").trim() === "Inspect") b.childNodes.forEach((n) => { if (n.nodeType === 3) n.textContent = ""; }); }), 800) |
| ui/cli-meta.js:201 | timer | setInterval(() => document.querySelectorAll("#wsp button").forEach((b) => { if (/^(Agent\|Files\|Code\|Preview\|Console\|Tools\|Inspect)$/.test((b.textContent\|\|"").trim())) b.childNodes.forEach((n) => { if (n.nodeType === 3) n.textContent = ""; }); }), 800) |
| ui/cli-meta.js:205 | timer | setInterval(() => document.querySelectorAll("#wsp p, #wsp h1, #wsp h2, #wsp h3").forEach((el) => { if (/workspace is live\|agent just ran\|watch the agent\|planning your project/i.test(el.textContent\|\|"")) el.style.display = "none"; }), 800) |
| ui/cli-meta.js:208 | timer | setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => { if (/workspace running task/i.test(el.textContent\|\|"") && el.children.length < 3) el.style.display = "none"; }), 800) |
| ui/cli-meta.js:211 | timer | setInterval(() => document.querySelectorAll("#wsp button *").forEach((el) => { if (/^(Agent\|Files\|Code\|Preview\|Console\|Tools\|Inspect)/.test((el.textContent\|\|"").trim()) && el.children.length===0) el.style.display="none"; }), 800) |
| ui/cli-meta.js:214 | timer | setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => { if (/^WORKSPACE$/i.test((el.textContent\|\|"").trim()) && el.children.length===0) el.style.display="none"; }), 800) |
| ui/cli-meta.js:217 | timer | setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => { if (/workspace/i.test(el.textContent\|\|"") && el.children.length===0 && el.textContent.length<20) el.style.display="none"; }), 800) |
| ui/cli-palette.js:8 | timer | setTimeout(() => boot.classList.add("boot-done"), 2600) |
| ui/cli-palette.js:28 | timer | setTimeout(() => { pal.hidden = true; }, 600) |
| ui/cli-palette.js:45 | timer | setInterval(() => { if (!document.hidden) ticker(); }, 30000) |
| ui/cli-rails.js:57 | timer | setInterval(() => { tick++; paint(); }, 3000) |
| ui/cli-rails.js:58 | timer | setInterval(() => { if (!document.hidden) refresh(); }, 20000) |
| ui/cli-rails.js:67 | timer | setInterval(() => { page++; const rows = document.querySelectorAll("#thread .msg, #thread .tl-row, #thread .sr-row").length; bottom.textContent = 'rows ${rows} · ${new Date().toLocaleTimeString()} · scroll ${Math.round(scrollY)} · page ${page}'; }, 2000) |
| ui/cli-rails.js:103 | timer | setInterval(() => { el.textContent = areas[i++ % areas.length](); }, 3500) |
| ui/command-palette.js:191 | timer | setTimeout(() => el.classList.remove("pal-flash"), 2400) |
| ui/command-palette.js:250 | timer | setTimeout(() => findInFiles(query), 280) |
| ui/core-markdown.js:206 | timer | setTimeout(() => { button.classList.remove("copied"); if (prior) button.setAttribute("aria-label", prior); }, (globalThis.konoTiming?.('timing_core_markdown_1') ?? 1800)) |
| ui/core-shell.js:68 | duration | KONO_SAVE_TEST_BACKOFF_MS = [1000, 2000, 5000, 10000, 15000] |
| ui/core-shell.js:73 | timer | setTimeout(r, ms) |
| ui/core-shell.js:79 | duration | wait = Math.max(KONO_SAVE_TEST_BACKOFF_MS[attempt], Math.min(30000, (err.retryAfterSec \|\| 0) * 1000)) |
| ui/core.js:112 | timer | setTimeout(() => t.hidden = true, bad ? (globalThis.konoTiming?.('timing_toast_error') ?? 6000) : (globalThis.konoTiming?.('timing_toast_success') ?? 3000)) |
| ui/core.js:176 | duration | waitSec = Math.max(1, Math.ceil(gate.waitMs / 1000)) |
| ui/core.js:206 | duration | deadline = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 1800 * 1000) |
| ui/core.js:206 | timer | AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 1800 * 1000) |
| ui/core.js:214 | duration | GET_RETRY_BACKOFF_MS = [2000, 5000, 10000, 20000, 30000] |
| ui/core.js:216 | timer | setTimeout(ok, ms) |
| ui/core.js:320 | duration | cooldownMs = breaker && !breakerExempt ? breaker.waitMs() : 0 |
| ui/core.js:323 | duration | waitMs = Math.max(jittered, cooldownMs, Math.min(30000, (err.retryAfterSec \|\| 0) * 1000)) |
| ui/core.js:345 | timer | setTimeout(() => idle.abort(error()), seconds * 1000) |
| ui/core.js:355 | duration | timeout: false |
| ui/editor-adorn.js:187 | duration | debounce = null |
| ui/editor-adorn.js:450 | timer | setTimeout(redecorate, 120) |
| ui/editor-adorn.js:457 | timer | setTimeout(redecorate, 120) |
| ui/editor-completion.js:13 | duration | deadline = null |
| ui/editor-completion.js:82 | timer | setTimeout(() => failed('Suggestions timed out. Try again.'), (globalThis.konoTiming?.('timing_editor_completion_1') ?? 30000)) |
| ui/editor-ctx-menu.js:73 | timer | setTimeout(() => ed.classList.add("wi-ctx-pressing"), 250) |
| ui/editor-ctx-menu.js:85 | timer | setTimeout(() => { suppressClick = false; }, 700) |
| ui/editor-ide.js:112 | timer | setTimeout(render, 60) |
| ui/editor-ide.js:159 | timer | setInterval(() => snapshot("auto"), 30000) |
| ui/editor-ide.js:367 | timer | setTimeout(() => { extraCursors.push({ s: ed.selectionStart, e: ed.selectionEnd }); scheduleRender(); }, 0) |
| ui/editor-ide.js:373 | timer | setTimeout(() => { const rect = ed.getBoundingClientRect(); const x = e.clientX - rect.left, y = e.clientY - rect.top; const col = Math.max(0, Math.floor((x + ed.scrollLeft - gutterWidth() - 4) / charWidth())); const line = Math.max(0, Math.floor((y + ed.scrollTop - 4) / lineHeight())); const lines = ed.value.split("\n"); if (line >= lines.length) return hidePopup(); const starts = [0]; for (let i = 0; i < ed.value.length; i++) if (ed.value[i] === "\n") starts.push(i + 1); showHover(starts[line] + Math.min(col, lines[line].length), x + 12, y + 18); }, 450) |
| ui/embeddings-page.js:169 | timer | setInterval(() => { if (!root.hidden && !document.hidden) refreshAll(); }, 15000) |
| ui/error-diag.js:206 | timer | setTimeout(() => { btn.textContent = "Copy diagnostics"; }, 2000) |
| ui/improvement-io.js:61 | timer | setTimeout(() => done(new Error('Candidate validation timed out')), (globalThis.konoTiming?.('timing_improvement_io_1') ?? 30000)) |
| ui/improvement-loop.js:22 | timer | setInterval(improvementTick, (globalThis.konoTiming?.('timing_improvement_loop_1') ?? 1000)) |
| ui/improvement-view.js:38 | duration | wait = running ? '' : improvementWaitReason() |
| ui/improvement-view.js:98 | timer | setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_improvement_view_1') ?? 1000)) |
| ui/library-forge.js:123 | timer | setTimeout(() => { const s = fgpParse(); if (s && fgpCompatible(s)) { if (fgpMode !== "controls") fgpSetMode("controls"); fgpRenderRows(s); } else if (s) fgpSetMode("advanced"); }, (globalThis.konoTiming?.('timing_library_forge_1') ?? 350)) |
| ui/library.js:310 | timer | setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_library_1') ?? 4000)) |
| ui/media.js:49 | timer | setTimeout(r, ms) |
| ui/pen.js:59 | timer | setTimeout(go, 560) |
| ui/pixel-capture.js:20 | timer | setTimeout(() => reject(new Error('Capture frame timed out')), (globalThis.konoTiming?.('timing_pixel_capture_1') ?? 4000)) |
| ui/preferences-view.js:194 | timer | setTimeout(() => URL.revokeObjectURL(a.href), 1000) |
| ui/rag-panel.js:135 | timer | setInterval(tick, 15000) |
| ui/runs-banner.js:18 | duration | age = (ts) => { const s = Math.max(0, Math.floor((Date.now() - ts) / 1000)); return s < 60 ? '${s}s' : s < 3600 ? '${Math.floor(s / 60)}m' : '${Math.floor(s / 3600)}h'; } |
| ui/runs-banner.js:116 | duration | RUNS_MIN_GAP_MS = 2500 |
| ui/sbx-diag.js:78 | timer | setTimeout(poll, 25) |
| ui/system-update.js:21 | timer | setTimeout(fn, ms) |
| ui/system-update.js:91 | duration | wait = Math.min(60000, 5000 * 2 ** (failures - 1)) |
| ui/tools.js:339 | duration | waitMs = [2000, 4000, 8000, 15000, 25000][saveTry] |
| ui/tools.js:342 | timer | setTimeout(r, waitMs) |
| ui/traces-viz.js:147 | duration | dur_ms: (s.end ?? Date.now()) - s.start |
| ui/traces-viz.js:156 | duration | dur_ms: r.dur |
| ui/traces.js:16 | duration | timeout: "var(--warn)" |
| ui/ui2-nav.js:27 | duration | settle = () => { goBase(v); syncNav(); requestAnimationFrame(() => { annotate(document); jumpState(); }); } |
| ui/ui2.js:38 | timer | setTimeout(() => progBar.classList.add("on"), (globalThis.konoTiming?.('timing_ui2_1') ?? 240)) |
| ui/viz-frame.js:139 | timer | setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_viz_frame_1') ?? 2000)) |
| ui/vs-studio.js:189 | timer | setTimeout(() => { rebuild(); drawMinimap(); }, 250) |
| ui/vs-studio.js:302 | timer | setTimeout(() => box.remove(), 120) |
| ui/workspace-analyze.js:186 | timer | setTimeout(() => reject(new Error("Rename analysis timed out.")), (globalThis.konoTiming?.('timing_workspace_analyze_1') ?? 30000)) |
| ui/workspace-analyze.js:222 | timer | setTimeout(() => reject(new Error("Move analysis timed out.")), (globalThis.konoTiming?.('timing_workspace_analyze_1') ?? 30000)) |
| ui/workspace-analyze.js:256 | timer | setTimeout(() => reject(new Error("Lifecycle analysis timed out.")), (globalThis.konoTiming?.('timing_workspace_analyze_1') ?? 30000)) |
| ui/workspace-analyze.js:480 | timer | setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_workspace_analyze_2') ?? 4000)) |
| ui/workspace-console.js:91 | timer | setTimeout(wspAutoFix, wsp.fixDelay ?? (globalThis.konoTiming?.('timing_autofix_delay') ?? 700)) |
| ui/workspace-console.js:176 | timer | setTimeout(wspReport, wsp.repDelay ?? (globalThis.konoTiming?.('timing_report_delay') ?? 1500)) |
| ui/workspace-console.js:190 | timer | setTimeout(() => wspCheck(), wsp.chkDelay ?? (globalThis.konoTiming?.('timing_check_delay') ?? 600)) |
| ui/workspace-console.js:226 | timer | setTimeout(r, wsp.settleMs ?? (globalThis.konoTiming?.('timing_preview_settle') ?? 900)) |
| ui/workspace-console.js:317 | timer | setTimeout(() => { if (!inp.value.trim()) { inp.value = draft; store.set("draft", draft); autosize(inp); } }, 0) |
| ui/workspace-editor.js:476 | timer | setTimeout(() => { if (wsp.editing === path && wsp.dirty && wsp.stale !== path && ed.isConnected) wspSaveFile(); }, secs * 1000) |
| ui/workspace-kit-harvest.js:189 | timer | setTimeout(() => kitAskAboutFile(), (globalThis.konoTiming?.('timing_workspace_kit_harvest_1') ?? 120)) |
| ui/workspace-kit-recipes.js:31 | timer | setTimeout(() => { kit.pendingEval.delete(id); replAppend("err", "✕ evaluation timed out — reload the preview and try again"); resolve(); }, (globalThis.konoTiming?.('timing_workspace_kit_recipes_1') ?? 4000)) |
| ui/workspace-kit-tools.js:47 | duration | wait_ms: (globalThis.konoTiming?.('timing_manual_debug_wait') ?? 4000) |
| ui/workspace-kit-tools.js:62 | duration | poll = setInterval(() => wspRunnerTick(true), (globalThis.konoTiming?.('timing_workspace_kit_tools_1') ?? 5000)) |
| ui/workspace-kit-tools.js:62 | timer | setInterval(() => wspRunnerTick(true), (globalThis.konoTiming?.('timing_workspace_kit_tools_1') ?? 5000)) |
| ui/workspace-kit-tools.js:64 | duration | timeout_ms: 30000 |
| ui/workspace-kit-tools.js:265 | timer | setTimeout(() => $("#gh-repo")?.scrollIntoView({ block: "center", behavior: "smooth" }), (globalThis.konoTiming?.('timing_workspace_kit_tools_2') ?? 250)) |
| ui/workspace-kit-wiring.js:96 | timer | setTimeout(() => { holdFired = true; kitFileMenu(b.dataset.p); }, (globalThis.konoTiming?.('timing_workspace_kit_wiring_1') ?? 480)) |
| ui/workspace-kit.js:105 | timer | setTimeout(kitSync, (globalThis.konoTiming?.('timing_workspace_kit_1') ?? 400)) |
| ui/workspace-kit.js:248 | timer | setTimeout(() => col.classList.remove("agent-flash"), 900) |
| ui/workspace-layout.js:174 | timer | setTimeout(() => h.removeEventListener("click", swallow, { capture: true }), 0) |
| ui/workspace-layout.js:356 | timer | setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_workspace_layout_1') ?? 4000)) |
| ui/workspace-prelude.js:127 | timer | setTimeout(() => { if (released) return resolve(wsp.run); const run = wsp.run; release(); if (run && !run.settled) run.settled = true; // wspAutoFix / probes must not wait on it forever wspLog({ level: "error", kind: "build", noFix: true, text: 'build did not finish within ${Math.round(capMs / 1000)}s (file reads, transpile or page load stalled); the preview was released — change a file or reload the preview to retry' }); resolve(wsp.run); }, capMs) |
| ui/workspace-prelude.js:208 | timer | setTimeout(fin, wsp.loadCapMs ?? (globalThis.konoTiming?.('timing_preview_load') ?? 2500)) |
| ui/workspace-prelude.js:226 | timer | setTimeout(wspBuild, ms ?? (globalThis.konoTiming?.('timing_workspace_prelude_1') ?? 60)) |
| ui/workspace-preview.js:47 | timer | setTimeout(r, Math.max(floor, [500, 1500, 4000, 10000][attempt])) |
| ui/workspace-read.js:65 | timer | setTimeout(r, 200 * (n + 1)) |
| ui/workspace-runner.js:2 | timer | setTimeout(r, ms) |
| ui/workspace-runner.js:167 | duration | poll:(globalThis.konoTiming?.('timing_test_poll') ?? 50) |
| ui/workspace-runner.js:231 | timer | setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_1') ?? 10000)) |
| ui/workspace-runner.js:232 | timer | setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_2') ?? 400)) |
| ui/workspace-runner.js:234 | timer | setTimeout(() => r({ ok: false, failure: { message: "the test did not finish before the configured result deadline (a step hung, or the page never loaded the test agent)" } }), (globalThis.konoTiming?.('timing_workspace_runner_3') ?? 20000)) |
| ui/workspace-runner.js:235 | timer | setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_4') ?? 150)) |
| ui/workspace-runner.js:271 | duration | wait_ms: (globalThis.konoTiming?.('timing_runner_wait') ?? 25000) |
| ui/workspace-runner.js:288 | timer | setInterval(wspRunnerTick, (globalThis.konoTiming?.('timing_workspace_runner_5') ?? 900)) |
| ui/workspace-runner.js:289 | timer | setTimeout(() => wspRunnerTick(true), (globalThis.konoTiming?.('timing_workspace_runner_6') ?? 1500)) |
| ui/workspace.js:28 | duration | WS_EXEC_TIMEOUT_MS = 90_000 |
| ui/workspace.js:29 | duration | WS_EXEC_DIRECT_TIMEOUT_MS = { app_runner: 60_000, app_debug: 120_000, app_test: 300_000 } |
| ui/workspace.js:39 | duration | wait = wsExecLastAt + wsExecPaceMs() - Date.now() |
| ui/workspace.js:40 | timer | setTimeout(r, wait) |
| ui/workspace.js:63 | duration | timeoutMs: WS_EXEC_TIMEOUT_MS |
| ui/workspace.js:74 | timer | setTimeout(r, Math.max(floor, [500, 1500, 4000, 10000][attempt])) |
| ui/workspace.js:92 | duration | timeoutMs: WS_EXEC_DIRECT_TIMEOUT_MS[name] ?? WS_EXEC_TIMEOUT_MS |
| ui/workspace.js:139 | duration | timeoutMs: WS_EXEC_TIMEOUT_MS |
| ui/workspace.js:148 | timer | setTimeout(r, Math.max(floor, [500, 1500, 4000, 10000][attempt])) |

