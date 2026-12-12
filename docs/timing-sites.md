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
| constants.ts:65 | root-duration | export const LEARN_TTL_MS = 30_000; |
| constants.ts:69 | root-duration | export const FORGED_TTL_MS = 30_000; |
| engine/core.ts:42 | timer | setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")) |
| engine/core.ts:42 | timer | operationalNumber("KONO_CAS_RETRY_BASE_MS") |
| engine/core.ts:42 | timer | operationalNumber("KONO_CAS_RETRY_JITTER_MS") |
| engine/core.ts:71 | duration | TOOL_SKILL_TTL_MS = 30_000 |
| engine/dispatch/failure.ts:133 | duration | cooldownSec = opts.cooldownSec ?? ({ content_policy: 0, context_length: 0, bad_request: 20, not_found: 120, rate_limit: clampSec(opts.retryAfterSec ?? 120, 5, 900), waf_challenge: 300, auth: 900, credits: 600, provider_block: 45, timeout: 60, upstream: 60, aborted: 0, } as const)[kind] |
| engine/dispatch/failure.ts:143 | duration | timeout: 60 |
| engine/dispatch/failure.ts:191 | duration | wait = retryAfterSec ? ' (retry in ~${retryAfterSec}s)' : "" |
| engine/dispatch/failure.ts:283 | duration | timeout: 1 |
| engine/dispatch/normalize.ts:105 | duration | timeoutMs: o.timeoutMs |
| engine/dispatch/read-idle.ts:43 | timer | setTimeout(() => resolve(true), ms) |
| engine/dispatch/skills.ts:34 | timer | setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")) |
| engine/dispatch/skills.ts:34 | timer | operationalNumber("KONO_CAS_RETRY_BASE_MS") |
| engine/dispatch/skills.ts:34 | timer | operationalNumber("KONO_CAS_RETRY_JITTER_MS") |
| engine/dispatch/timeouts.ts:13 | timer | setTimeout(() => { const error = new Error('TIMEOUT_UPSTREAM_${phase}: ${ms}ms'); abort(error); reject(error); }, ms) |
| engine/dispatch/upstream.ts:60 | timer | setTimeout(() => { void reader.cancel().catch(() => {}); resolve(new Uint8Array(0)); }, operationalNumber("KONO_UPSTREAM_ERROR_BODY_MS")) |
| engine/dispatch/upstream.ts:60 | timer | operationalNumber("KONO_UPSTREAM_ERROR_BODY_MS") |
| engine/dispatch/upstream.ts:95 | timer | timeoutSetting("KONO_UPSTREAM_FIRST_TOKEN_MS", 20_000) |
| engine/dispatch/upstream.ts:166 | timer | timeoutSetting("KONO_UPSTREAM_STALL_CHECKPOINT_MS", 60_000) |
| engine/dispatch/upstream.ts:168 | duration | budget_ms: readMonitor.budgetMs |
| engine/dispatch/upstream.ts:168 | duration | remaining_ms: readMonitor.pendingSince === undefined ? null : Math.max(0, Math.round(readMonitor.budgetMs - (performance.now() - readMonitor.pendingSince))) |
| engine/dispatch/upstream.ts:170 | duration | stall_ms: info.stallMs |
| engine/learning.ts:66 | timer | setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * Math.min(10, operationalNumber("KONO_CAS_RETRY_JITTER_MS"))) |
| engine/learning.ts:66 | timer | operationalNumber("KONO_CAS_RETRY_BASE_MS") |
| engine/learning.ts:66 | timer | operationalNumber("KONO_CAS_RETRY_JITTER_MS") |
| engine/learning.ts:206 | duration | BREAKER_OPEN_MS = 300000 |
| engine/learning.ts:241 | duration | ewma_ttft_ms: Math.exp(posterior.mu) |
| engine/learning.ts:301 | timer | operationalNumber("KONO_PROVIDER_BREAKER_OPEN_MS") |
| engine/learning.ts:303 | timer | operationalNumber("KONO_PROVIDER_BREAKER_OPEN_MS") |
| engine/learning.ts:315 | duration | cooldownMs = Math.max(f.cooldownSec * 1000, jittered) |
| engine/learning.ts:322 | duration | ewma_ttft_ms: f.kind === "rate_limit" ? r.ewma_ttft_ms : Math.min(18000, r.ewma_ttft_ms * 1.4) |
| engine/mesh/forged.ts:38 | duration | deadlineMs: ctx.deadlineMs |
| engine/mesh/forged.ts:84 | duration | timeout_ms: input.timeout_ms === undefined ? undefined : Math.round(clampNum(Number(input.timeout_ms) \|\| 4000, 100, 30_000)) |
| engine/mesh/forged.ts:105 | duration | timeoutMs: def.timeout_ms |
| engine/mesh/tools.ts:53 | duration | ewma_ttft_ms: c.ewmaTtftMs |
| engine/mesh/tools.ts:55 | duration | expected_ms: c.expectedFastMs |
| engine/mesh/tools.ts:160 | duration | expected_ms: c.expectedFastMs |
| engine/mesh/tools.ts:245 | duration | timeout_ms: { type: "integer", minimum: 100, maximum: 30000 } |
| engine/providers/candidates.ts:76 | duration | ewma_ttft_ms: 2500 |
| engine/providers/candidates.ts:209 | timer | setTimeout(() => ctrl.abort(), operationalNumber("KONO_CANDIDATE_PROBE_MS")) |
| engine/providers/candidates.ts:209 | timer | operationalNumber("KONO_CANDIDATE_PROBE_MS") |
| engine/providers/candidates.ts:277 | timer | setTimeout(() => ctrl.abort(), operationalNumber("KONO_CANDIDATE_AUDIT_MS")) |
| engine/providers/candidates.ts:277 | timer | operationalNumber("KONO_CANDIDATE_AUDIT_MS") |
| engine/providers/sync.ts:115 | duration | ewma_ttft_ms: 2500.0 |
| engine/providers/sync.ts:146 | timer | setTimeout(() => ctrl.abort(), operationalNumber("KONO_PROVIDER_SYNC_MS")) |
| engine/providers/sync.ts:146 | timer | operationalNumber("KONO_PROVIDER_SYNC_MS") |
| engine/registry.ts:262 | timer | setTimeout(() => ctrl.abort(), operationalNumber("KONO_REGISTRY_FETCH_MS")) |
| engine/registry.ts:262 | timer | operationalNumber("KONO_REGISTRY_FETCH_MS") |
| engine/runtime-settings.ts:47 | timer | timeoutSetting(rule.name.replace("_CEIL_", "_FLOOR_"), rules.find((r) => r.name === rule.name.replace("_CEIL_", "_FLOOR_"))!.default) |
| engine/speciation/dispatch.ts:29 | timer | setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")) |
| engine/speciation/dispatch.ts:29 | timer | operationalNumber("KONO_CAS_RETRY_BASE_MS") |
| engine/speciation/dispatch.ts:29 | timer | operationalNumber("KONO_CAS_RETRY_JITTER_MS") |
| engine/speciation/gauntlet.ts:18 | timer | setTimeout(() => ctrl.abort(new Error("PROBE_TIMEOUT")), deadlineMs) |
| engine/speciation/gauntlet.ts:23 | duration | deadlineMs: performance.now() + deadlineMs |
| engine/speciation/gauntlet.ts:75 | duration | timeout_ms: candidate.timeout_ms |
| engine/speciation/operators.ts:29 | duration | timeout_ms: parent.timeout_ms |
| engine/speciation/operators.ts:120 | duration | timeout_ms: next |
| engine/speciation/operators.ts:143 | timer | AbortSignal.timeout(operationalNumber("KONO_SPECIATION_GENERATE_MS")) |
| engine/speciation/operators.ts:143 | timer | operationalNumber("KONO_SPECIATION_GENERATE_MS") |
| engine/speciation/select.ts:48 | duration | timeout_ms: winner.timeout_ms |
| engine/speciation/store.ts:95 | timer | operationalNumber("KONO_SPECIATION_REFRESH_MS") |
| engine/speciation/store.ts:146 | duration | timeout_ms: def.timeout_ms |
| engine/speciation/views.ts:40 | duration | timeout_ms: v.timeout_ms ?? null |
| engine/specific-endpoints.ts:61 | timer | setTimeout(()=>control.abort(new Error('TIMEOUT_MODELS')),timeoutSetting('KONO_SPECIFIC_MODELS_MS',10000,60000)) |
| engine/specific-endpoints.ts:61 | timer | timeoutSetting('KONO_SPECIFIC_MODELS_MS',10000,60000) |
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
| host/intake.ts:51 | timer | operationalNumber('KONO_HOST_${mode.toUpperCase()}_BUDGET_MS') |
| host/intake.ts:249 | timer | operationalNumber("KONO_HOST_CHUNK_MS") |
| host/intake.ts:249 | timer | operationalNumber("KONO_HOST_TOOL_MS") |
| host/intake.ts:470 | duration | budget_ms: budgetMs |
| host/support.ts:152 | timer | setTimeout(finish, ms) |
| host/support.ts:217 | timer | setTimeout( () => ctrl.abort(new Error('DEADLINE: ${label} exceeded ${Math.round(ms)}ms')), Math.max(1, ms), ) |
| host/support.ts:237 | duration | timeout = new Promise<{ v: T \| undefined }>((resolve) => { timer = setTimeout(() => resolve({ v: undefined }), Math.max(1, ms)); }) |
| host/support.ts:238 | timer | setTimeout(() => resolve({ v: undefined }), Math.max(1, ms)) |
| hydrate.ts:1 | root-duration | import { operationalNumber } from "./engine/operational-settings.ts"; |
| hydrate.ts:21 | root-duration | if (Date.now() - l1LastHydrated >= operationalNumber("KONO_L1_REFRESH_MS")) refresh().catch((e) => console.error("L1 refresh:", e)); |
| hydrate.ts:73 | root-duration | if (Date.now() - toolSkillsHydratedAt >= operationalNumber("KONO_SKILL_REFRESH_MS")) refresh().catch((e) => console.error("tool skill refresh:", e)); |
| hydrate.ts:121 | root-duration | if (Date.now() - learnHydratedAt >= operationalNumber("KONO_LEARNING_REFRESH_MS")) refresh().catch((e) => console.error("learning refresh:", e)); |
| hydrate.ts:129 | root-duration | if (now - kappaCache.at < operationalNumber("KONO_LEARNING_REFRESH_MS")) return kappaCache.value; |
| hydrate.ts:175 | root-duration | if (force \|\| Date.now() - forgedHydratedAt >= operationalNumber("KONO_FORGED_REFRESH_MS")) return refresh(); |
| kv-store.ts:1 | root-duration | import { operationalNumber } from "./engine/operational-settings.ts"; |
| kv-store.ts:56 | root-duration | const RETRY_DELAYS_MS = [100, 300, 700, 1500]; |
| kv-store.ts:59 | root-duration | for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) { |
| kv-store.ts:64 | root-duration | if (attempt < RETRY_DELAYS_MS.length) { |
| kv-store.ts:65 | root-duration | await new Promise((r) => setTimeout(r, operationalNumber('KONO_SQL_RETRY${attempt + 1}_MS'))); |
| main.ts:136 | root-duration | if (typeof Deno.cron === "function") { |
| main.ts:137 | root-duration | Deno.cron("canary-probe", "*/30 * * * *", async () => { |
| main.ts:140 | root-duration | Deno.cron("tail-resurrection", "*/10 * * * *", async () => { |
| main.ts:143 | root-duration | Deno.cron("tool-evolution", "0 * * * *", async () => { |
| routes/agent-run/route.ts:201 | timer | setInterval(() => send(": hb\n\n"), operationalNumber("KONO_AGENT_HEARTBEAT_MS")) |
| routes/agent-run/route.ts:201 | timer | operationalNumber("KONO_AGENT_HEARTBEAT_MS") |
| routes/chat-learning.ts:69 | timer | operationalNumber("KONO_DECISION_RETENTION_MS") |
| routes/chat.ts:95 | duration | tier_budget_ms: r.tierBudgetMs ?? null |
| routes/chat.ts:96 | duration | tier_elapsed_ms: r.tierStartedAt !== undefined ? Math.round(now - r.tierStartedAt) : null |
| routes/chat.ts:97 | duration | tier_remaining_ms: r.tierStartedAt !== undefined && r.tierBudgetMs !== undefined ? Math.max(0, Math.round(r.tierBudgetMs - (now - r.tierStartedAt))) : null |
| routes/chat.ts:99 | duration | elapsed_ago_ms: Math.round(now - r.lastFailure.at) |
| routes/chat.ts:100 | duration | wait_ms: r.benchRetry.waitMs |
| routes/chat.ts:100 | duration | elapsed_ago_ms: Math.round(now - r.benchRetry.at) |
| routes/chat.ts:103 | duration | global_remaining_ms: Math.round(lifetime.remainingMs) |
| routes/chat/buffered.ts:317 | duration | ttft_ms: res.ttftMs |
| routes/chat/buffered.ts:318 | duration | total_ms: res.totalMs |
| routes/chat/buffered.ts:350 | duration | observed_ttft_ms: res.ttftMs |
| routes/chat/buffered.ts:351 | duration | observed_total_ms: res.totalMs |
| routes/chat/checkpoint-store.ts:11 | duration | RUN_CHECKPOINT_TTL_MS = 7 * 86_400_000 |
| routes/chat/checkpoint.ts:61 | duration | RUN_CHECKPOINT_MIN_INTERVAL_MS = 5_000 |
| routes/chat/dispatch.ts:46 | timer | timeoutSetting('KONO_CHAT_TIER1_${mode.toUpperCase()}_MS', mode === "reasoning" ? 30_000 : mode === "fast" ? 10_000 : 30_000) |
| routes/chat/dispatch.ts:52 | timer | timeoutSetting('KONO_CHAT_TIER2_${mode.toUpperCase()}_MS', mode === "reasoning" ? 20_000 : 10_000) |
| routes/chat/dispatch.ts:66 | timer | timeoutSetting('KONO_CHAT_TIER3_${mode.toUpperCase()}_MS', mode === "reasoning" ? 20_000 : 10_000) |
| routes/chat/dispatch.ts:74 | timer | timeoutSetting('KONO_CHAT_TIER4_${mode.toUpperCase()}_MS', mode === "reasoning" ? 20_000 : 10_000) |
| routes/chat/dispatch.ts:127 | timer | setTimeout( () => tierCtrl.abort(new Error('TIER_BUDGET: ${tier.label} exceeded ${tier.budgetMs}ms')), tier.budgetMs, ) |
| routes/chat/dispatch.ts:132 | duration | budget_ms: tier.budgetMs |
| routes/chat/dispatch.ts:157 | duration | BENCH_RESET_WAITS_MS = [timeoutSetting("KONO_CHAT_BENCH_WAIT_MS", 1_000, 10_000)] |
| routes/chat/dispatch.ts:157 | timer | timeoutSetting("KONO_CHAT_BENCH_WAIT_MS", 1_000, 10_000) |
| routes/chat/dispatch.ts:175 | duration | waitMs = BENCH_RESET_WAITS_MS[attempt] |
| routes/chat/dispatch.ts:176 | duration | wait_ms: waitMs |
| routes/chat/dispatch.ts:186 | timer | setTimeout(done, waitMs) |
| routes/chat/idle.ts:6 | duration | HEARTBEAT_MS = 5_000 |
| routes/chat/idle.ts:7 | timer | operationalNumber("KONO_ROUTING_HEARTBEAT_MS") |
| routes/chat/idle.ts:17 | duration | timeout = reason.includes("TIMEOUT") |
| routes/chat/idle.ts:23 | timer | operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS") |
| routes/chat/idle.ts:30 | timer | operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS") |
| routes/chat/idle.ts:36 | duration | poll = () => Promise.race([next, new Promise<null>((res) => quiet = setTimeout(() => res(null), telemetry ? Math.min(idle, Math.max(1, nextStatusAt - performance.now())) : idle))]) |
| routes/chat/idle.ts:36 | timer | setTimeout(() => res(null), telemetry ? Math.min(idle, Math.max(1, nextStatusAt - performance.now())) : idle) |
| routes/chat/idle.ts:38 | timer | operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS") |
| routes/chat/idle.ts:88 | timer | setTimeout(() => res(undefined), idle) |
| routes/chat/idle.ts:106 | timer | setInterval(() => send(" "), idle) |
| routes/chat/lifetime.ts:21 | duration | RUN_WALL_BUDGET_MS = 1_800_000 |
| routes/chat/lifetime.ts:22 | timer | timeoutSetting("KONO_RUN_WALL_BUDGET_MS", RUN_WALL_BUDGET_MS, 1_800_000) |
| routes/chat/lifetime.ts:33 | duration | CHAT_DEADLINE_FLOOR_MS = 300_000 |
| routes/chat/lifetime.ts:81 | timer | setTimeout(() => { if (this.disposed \|\| this.signal.aborted) return; this.abort(this.budgetExhaustedError()); }, this.remainingMs) |
| routes/chat/lifetime.ts:128 | timer | setTimeout(() => { resolve(null); local.abort(new Error("PREFLIGHT_LIMIT")); }, ms) |
| routes/chat/setup.ts:150 | duration | deadlineMs: Date.now() + operationalNumber("KONO_PREFLIGHT_SPECIALIST_MS") |
| routes/chat/setup.ts:150 | timer | operationalNumber("KONO_PREFLIGHT_SPECIALIST_MS") |
| routes/chat/specific.ts:20 | timer | setTimeout(()=>control.abort(new Error('Specific endpoint first-token budget exceeded.')),timeoutSetting('KONO_SPECIFIC_ATTEMPT_MS',20000)) |
| routes/chat/specific.ts:20 | timer | timeoutSetting('KONO_SPECIFIC_ATTEMPT_MS',20000) |
| routes/chat/stream.ts:101 | timer | setTimeout(() => res(undefined), routingHeartbeatMs()) |
| routes/chat/stream.ts:122 | duration | ttft_ms: up.ttftMs |
| routes/chat/stream.ts:401 | duration | ttft_ms: up.ttftMs |
| routes/chat/stream.ts:402 | duration | total_ms: totalMs |
| routes/chat/tool-display.ts:7 | timer | operationalNumber("KONO_CHAT_TOOL_ROUND_CHARS") |
| routes/chat/tool-display.ts:8 | timer | operationalNumber("KONO_CHAT_TOOL_RESULT_CHARS") |
| routes/chat/tool-display.ts:9 | timer | operationalNumber("KONO_CHAT_ASSISTANT_INTERIM_CHARS") |
| routes/dispatch/degraded.ts:39 | duration | retry_after_sec: f.retryAfterSec |
| routes/dispatch/guard.ts:210 | timer | operationalNumber("KONO_CHAT_REPEAT_READ_ROUNDS") |
| routes/dispatch/hedge.ts:127 | timer | timeoutSetting('KONO_CHAT_KILL_FLOOR_${mode.toUpperCase()}_MS', Math.min(base.killFloorMs, mode === "reasoning" ? 20_000 : 6_000)) |
| routes/dispatch/hedge.ts:131 | timer | operationalNumber('${hedgePrefix}_MIN_MS') |
| routes/dispatch/hedge.ts:132 | timer | operationalNumber('${hedgePrefix}_MAX_MS') |
| routes/dispatch/hedge.ts:133 | timer | timeoutSetting('KONO_CHAT_KILL_CEIL_${mode.toUpperCase()}_MS', mode === "reasoning" ? 45_000 : 30_000) |
| routes/dispatch/hedge.ts:187 | timer | setTimeout(() => ctrl.abort(new Error('TIMEOUT_FIRST_TOKEN: ${killMs}ms')), killMs) |
| routes/dispatch/hedge.ts:202 | duration | hedge_ms: Math.round(hedgeDelayMs) |
| routes/dispatch/hedge.ts:203 | duration | kill_ms: Math.round(killMs) |
| routes/dispatch/hedge.ts:217 | duration | ttft_ms: up.ttftMs |
| routes/dispatch/hedge.ts:224 | duration | ttft_ms: up.ttftMs |
| routes/dispatch/hedge.ts:262 | timer | setTimeout(launch, hedgeDelayMs) |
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
| routes/images.ts:220 | duration | DEADLINE_MS = operationalNumber("KONO_IMAGE_TOTAL_MS") |
| routes/images.ts:220 | timer | operationalNumber("KONO_IMAGE_TOTAL_MS") |
| routes/images.ts:221 | duration | deadline = Date.now() + DEADLINE_MS |
| routes/images.ts:255 | timer | setTimeout(r, operationalNumber("KONO_IMAGE_SWEEP_WAIT_MS")) |
| routes/images.ts:255 | timer | operationalNumber("KONO_IMAGE_SWEEP_WAIT_MS") |
| routes/images.ts:269 | timer | AbortSignal.timeout(operationalNumber("KONO_IMAGE_DOWNLOAD_MS")) |
| routes/images.ts:269 | timer | operationalNumber("KONO_IMAGE_DOWNLOAD_MS") |
| routes/protocols/a2a.ts:31 | timer | operationalNumber("KONO_PROTOCOL_RETENTION_MS") |
| routes/protocols/a2a.ts:232 | duration | deadline = Date.now() + 600_000 |
| routes/protocols/a2a.ts:234 | timer | setTimeout(r, operationalNumber("KONO_PROTOCOL_TASK_POLL_MS")) |
| routes/protocols/a2a.ts:234 | timer | operationalNumber("KONO_PROTOCOL_TASK_POLL_MS") |
| routes/protocols/responses.ts:103 | timer | operationalNumber("KONO_PROTOCOL_RETENTION_MS") |
| routes/protocols/responses.ts:178 | timer | operationalNumber("KONO_PROTOCOL_RETENTION_MS") |
| routes/protocols/shared.ts:10 | duration | DAY_MS = 86_400_000 |
| routes/specific-endpoints.ts:41 | timer | AbortSignal.timeout(timeoutSetting('KONO_SPECIFIC_PROBE_MS',10000,60000)) |
| routes/specific-endpoints.ts:41 | timer | timeoutSetting('KONO_SPECIFIC_PROBE_MS',10000,60000) |
| routes/tools.ts:142 | duration | timeoutMs = body.timeout_ms === undefined ? undefined : Math.round(clampNum(Number(body.timeout_ms) \|\| 4000, 50, 10_000_000)) |
| routes/traces.ts:35 | timer | setInterval(() => send(": hb\n\n"), operationalNumber("KONO_TRACE_HEARTBEAT_MS")) |
| routes/traces.ts:35 | timer | operationalNumber("KONO_TRACE_HEARTBEAT_MS") |
| state.ts:125 | root-duration | export const DECISION_TTL_MS = 7 * 86_400_000; |
| tool-plane/execute.ts:33 | duration | DEFAULT_TOOL_TIMEOUT_MS = 4_000 |
| tool-plane/execute.ts:41 | duration | MAX_TOOL_TIMEOUT_MS = 900_000 |
| tool-plane/execute.ts:182 | timer | operationalNumber("KONO_TOOL_RESULT_BYTES") |
| tool-plane/execute.ts:241 | timer | operationalNumber(toolTimeoutKey(tool.name)) |
| tool-plane/execute.ts:242 | duration | timeoutMs = positiveLimit(options.timeoutMs, toolTimeout, MAX_TOOL_TIMEOUT_MS) |
| tool-plane/execute.ts:247 | timer | setTimeout(() => ctrl.abort(new Error("TOOL_TIMEOUT")), timeoutMs) |
| tool-plane/execute.ts:251 | duration | deadlineMs: performance.now() + timeoutMs |
| tool-plane/execute.ts:259 | duration | deadline = new Promise<never>((_resolve, reject) => { const abort = () => reject(ctrl.signal.reason ?? new Error("TOOL_TIMEOUT")); ctrl.signal.addEventListener("abort", abort, { once: true }); if (ctrl.signal.aborted) abort(); }) |
| tool-plane/skills.ts:96 | duration | mu_log_ms: Math.log(2) |
| tool-plane/skills.ts:97 | duration | var_log_ms: 0.9 |
| tool-plane/skills.ts:135 | duration | mu_log_ms: posterior.mu |
| tool-plane/skills.ts:136 | duration | var_log_ms: posterior.variance |
| toolbox/clipboard.ts:45 | duration | ttl_seconds: { type: "integer", minimum: 0, maximum: 2_592_000, default: 0, description: "0 = never expires.", } |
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
| toolbox/compute/text.ts:305 | duration | reading_time_seconds: Math.round((words.length / 230) * 60) |
| toolbox/compute/time-tool.ts:37 | duration | epoch_ms: ms |
| toolbox/compute/time.ts:5 | duration | UNIT_MS: Record<string, number> = { ms: 1, msec: 1, millisecond: 1, milliseconds: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000, h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: 86_400_000, day: 86_400_000, days: 86_400_000, w: 604_800_000, week: 604_800_000, weeks: 604_800_000, mo: 2_592_000_000, month: 2_592_000_000, months: 2_592_000_000, y: 31_536_000_000, yr: 31_536_000_000, year: 31_536_000_000, years: 31_536_000_000, } |
| toolbox/context-rag.ts:178 | duration | took_ms: Math.max(0, Math.round(performance.now() - started)) |
| toolbox/context-rag.ts:191 | duration | timeoutMs: 30_000 |
| toolbox/context-rag.ts:220 | duration | timeoutMs: 30_000 |
| toolbox/durable-workflow.ts:68 | duration | timeoutMs: 900_000 |
| toolbox/durable-workflow.ts:98 | duration | timeoutMs = Math.max(1, Math.min(operationalNumber("KONO_WORKFLOW_STEP_MS"), Math.floor(ctx.deadlineMs - performance.now()))) |
| toolbox/durable-workflow.ts:98 | timer | operationalNumber("KONO_WORKFLOW_STEP_MS") |
| toolbox/durable-workflow.ts:99 | timer | AbortSignal.timeout(timeoutMs) |
| toolbox/evaluation.ts:57 | duration | timeoutMs: 900_000 |
| toolbox/evaluation.ts:79 | duration | timeoutMs=Math.max(1,Math.min(operationalNumber("KONO_EVALUATION_CASE_MS"),Math.floor(ctx.deadlineMs-performance.now()))) |
| toolbox/evaluation.ts:79 | timer | operationalNumber("KONO_EVALUATION_CASE_MS") |
| toolbox/evaluation.ts:81 | timer | AbortSignal.timeout(timeoutMs) |
| toolbox/files/ast-tools.ts:84 | duration | timeoutMs: 20_000 |
| toolbox/files/ast-tools.ts:174 | duration | timeoutMs: 30_000 |
| toolbox/files/ast-tools.ts:232 | duration | timeoutMs: 30_000 |
| toolbox/files/ast-tools.ts:345 | duration | timeoutMs: 20_000 |
| toolbox/files/checkpoint.ts:34 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:35 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:38 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:100 | duration | timeoutMs: 30_000 |
| toolbox/files/checkpoint.ts:109 | duration | expires_in_seconds: Math.floor(operationalNumber("KONO_CHECKPOINT_RETENTION_MS") / 1000) |
| toolbox/files/checkpoint.ts:109 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:115 | duration | timeoutMs: 20_000 |
| toolbox/files/checkpoint.ts:121 | duration | expires_in_seconds: Math.floor(operationalNumber("KONO_CHECKPOINT_RETENTION_MS") / 1000) |
| toolbox/files/checkpoint.ts:121 | timer | operationalNumber("KONO_CHECKPOINT_RETENTION_MS") |
| toolbox/files/checkpoint.ts:128 | duration | timeoutMs: 60_000 |
| toolbox/files/read.ts:21 | duration | timeoutMs: 20_000 |
| toolbox/files/store.ts:112 | duration | QUICK_CHECK_BUDGET_MS = 5_000 |
| toolbox/files/store.ts:129 | timer | setTimeout(() => resolve(null), budget) |
| toolbox/files/tools.ts:22 | duration | timeoutMs: 30_000 |
| toolbox/files/tools.ts:84 | duration | timeoutMs: 20_000 |
| toolbox/files/tools.ts:116 | duration | timeoutMs: 30_000 |
| toolbox/files/tools.ts:173 | duration | timeoutMs: 30_000 |
| toolbox/files/tools.ts:260 | duration | timeoutMs: 30_000 |
| toolbox/files/tools.ts:300 | duration | timeoutMs: 30_000 |
| toolbox/neural-embed.ts:38 | duration | timeoutMs = Math.max(1000, Number(Deno.env.get("KONO_EMBED_LOCAL_TIMEOUT_MS")) \|\| 60_000) |
| toolbox/neural-embed.ts:56 | timer | setTimeout(() => resolve(null), timeoutMs) |
| toolbox/peers.ts:94 | timer | AbortSignal.timeout(operationalNumber("KONO_PEER_REQUEST_MS")) |
| toolbox/peers.ts:94 | timer | operationalNumber("KONO_PEER_REQUEST_MS") |
| toolbox/peers.ts:141 | timer | AbortSignal.timeout(operationalNumber("KONO_PEER_CLEANUP_MS")) |
| toolbox/peers.ts:141 | timer | operationalNumber("KONO_PEER_CLEANUP_MS") |
| toolbox/peers.ts:152 | duration | timeoutMs: 25000 |
| toolbox/project.ts:132 | duration | age = Math.round((Date.now() - r.at) / 1000) |
| toolbox/project.ts:154 | duration | timeoutMs: 30_000 |
| toolbox/project.ts:180 | duration | timeoutMs: 6_000 |
| toolbox/project.ts:222 | duration | timeoutMs: 20_000 |
| toolbox/project.ts:228 | duration | wait_ms: { type: "integer", minimum: 0, maximum: 15000, default: 5000, description: "Wait up to this long for the browser runner to build and report the current files (0 = request a probe without waiting)." } |
| toolbox/project.ts:243 | duration | wait = Math.max(0, Math.min(15_000, args.wait_ms === undefined ? 5000 : Number(args.wait_ms) \|\| 0)) |
| toolbox/project.ts:249 | duration | deadlineMs: ctx.deadlineMs - 1500 |
| toolbox/rag.ts:92 | duration | timeoutMs: 20_000 |
| toolbox/rag.ts:116 | duration | timeoutMs: 60_000 |
| toolbox/rag.ts:437 | duration | took_ms: Math.max(0, Math.round(performance.now() - started)) |
| toolbox/skills.ts:16 | timer | operationalNumber("KONO_SKILL_OBSERVATION_RETENTION_MS") |
| toolbox/skills.ts:22 | duration | timeoutMs: 30000 |
| toolbox/skills.ts:77 | duration | timeoutMs: 30000 |
| toolbox/skills.ts:86 | duration | timeoutMs: 30000 |
| toolbox/skills.ts:96 | duration | timeoutMs: 30000 |
| toolbox/specialist.ts:13 | duration | timeoutMs: 180_000 |
| toolbox/store.ts:238 | timer | operationalNumber("KONO_STORE_CACHE_MS") |
| toolbox/team.ts:115 | duration | timeoutMs: 900_000 |
| toolbox/team.ts:159 | timer | operationalNumber("KONO_TEAM_AGENT_MS") |
| toolbox/team.ts:160 | duration | timeout = AbortSignal.timeout(ms) |
| toolbox/team.ts:160 | timer | AbortSignal.timeout(ms) |
| toolbox/team.ts:163 | duration | timeoutMs: ms |
| toolbox/testing/cases.ts:27 | timer | operationalNumber("KONO_RUNNER_FRESH_MS") |
| toolbox/testing/probe.ts:19 | timer | operationalNumber("KONO_PROBE_RETENTION_MS") |
| toolbox/testing/probe.ts:26 | timer | operationalNumber("KONO_PROBE_MAX_AGE_MS") |
| toolbox/testing/probe.ts:55 | timer | setTimeout(r, operationalNumber("KONO_PROBE_RESULT_POLL_MS")) |
| toolbox/testing/probe.ts:55 | timer | operationalNumber("KONO_PROBE_RESULT_POLL_MS") |
| toolbox/testing/probe.ts:59 | timer | operationalNumber("KONO_PROBE_NUDGE_MS") |
| toolbox/testing/probe.ts:60 | timer | operationalNumber("KONO_PROBE_HEARTBEAT_CHECK_MS") |
| toolbox/testing/tools.ts:15 | duration | timeoutMs: 75_000 |
| toolbox/testing/tools.ts:26 | duration | timeout_ms: { type: "integer", minimum: 5000, maximum: 60000, default: 30000 } |
| toolbox/testing/tools.ts:37 | duration | timeout = Math.max(5000, Math.min(60000, Number(args.timeout_ms ?? 30000))) |
| toolbox/testing/tools.ts:38 | duration | timeout_ms: timeout |
| toolbox/testing/tools.ts:40 | duration | deadline = Math.min(ctx.deadlineMs - 1000, performance.now() + timeout + 4000) |
| toolbox/testing/tools.ts:43 | timer | setTimeout(r, operationalNumber("KONO_TEST_RESULT_POLL_MS")) |
| toolbox/testing/tools.ts:43 | timer | operationalNumber("KONO_TEST_RESULT_POLL_MS") |
| toolbox/testing/tools.ts:64 | duration | timeoutMs: 30_000 |
| toolbox/testing/tools.ts:72 | duration | wait_ms: { type: "integer", minimum: 0, maximum: 25000, description: "take only: hold the call this long waiting for a job to appear." } |
| toolbox/testing/tools.ts:83 | duration | waitMs = Math.max(0, Math.min(25_000, Number(args.wait_ms ?? 0))) |
| toolbox/testing/tools.ts:97 | timer | setTimeout(r, operationalNumber("KONO_RUNNER_TAKE_POLL_MS")) |
| toolbox/testing/tools.ts:97 | timer | operationalNumber("KONO_RUNNER_TAKE_POLL_MS") |
| toolbox/vector.ts:28 | timer | AbortSignal.timeout(operationalNumber("KONO_EMBED_REQUEST_MS")) |
| toolbox/vector.ts:28 | timer | operationalNumber("KONO_EMBED_REQUEST_MS") |
| toolbox/vector.ts:61 | duration | timeoutMs: 25_000 |
| toolbox/web/fetch.ts:31 | duration | timeout = AbortSignal.timeout(Math.max(250, timeoutMs)) |
| toolbox/web/fetch.ts:31 | timer | AbortSignal.timeout(Math.max(250, timeoutMs)) |
| toolbox/web/fetch.ts:89 | duration | timeoutMs = opts.timeoutMs ?? operationalNumber("KONO_WEB_REQUEST_MS") |
| toolbox/web/fetch.ts:89 | timer | operationalNumber("KONO_WEB_REQUEST_MS") |
| toolbox/web/fetch.ts:93 | timer | operationalNumber("KONO_WEB_CACHE_MS") |
| toolbox/web/search.ts:52 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:52 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:67 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:67 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:81 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:81 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/search.ts:96 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FALLBACK_MS") |
| toolbox/web/search.ts:96 | timer | operationalNumber("KONO_WEB_SEARCH_FALLBACK_MS") |
| toolbox/web/ssrf.ts:8 | duration | DEFAULT_CACHE_MS = 15 * 60_000 |
| toolbox/web/tools.ts:22 | duration | timeoutMs: 30_000 |
| toolbox/web/tools.ts:119 | duration | timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/tools.ts:119 | timer | operationalNumber("KONO_WEB_SEARCH_FETCH_MS") |
| toolbox/web/tools.ts:149 | duration | timeoutMs: 30_000 |
| toolbox/web/tools.ts:167 | duration | cache_seconds: { type: "integer", minimum: 0, maximum: 86_400, default: 900, } |
| toolbox/web/tools.ts:183 | duration | timeoutMs: operationalNumber("KONO_WEB_REQUEST_MS") |
| toolbox/web/tools.ts:183 | timer | operationalNumber("KONO_WEB_REQUEST_MS") |
| toolbox/web/tools.ts:254 | duration | timeoutMs: 30_000 |
| toolbox/web/tools.ts:277 | duration | timeout_ms: { type: "integer", minimum: 500, maximum: 30_000, default: 20_000, } |
| toolbox/web/tools.ts:324 | duration | timeoutMs: Number(args.timeout_ms ?? 20_000) |
| toolbox/workflow.ts:40 | duration | timeoutMs: 900_000 |
| toolbox/workflow.ts:79 | duration | timeoutMs = Math.max(1, Math.min(operationalNumber("KONO_WORKFLOW_STEP_MS"), Math.floor(ctx.deadlineMs - performance.now()))) |
| toolbox/workflow.ts:79 | timer | operationalNumber("KONO_WORKFLOW_STEP_MS") |
| toolbox/workflow.ts:80 | timer | AbortSignal.timeout(timeoutMs) |
| toolbox/workflow.ts:112 | duration | timeoutMs: 30000 |
| toolbox/workflow.ts:119 | duration | age = typeof run.updated === "number" && Number.isFinite(run.updated) ? Date.now() - run.updated : null |
| toolbox/workflow.ts:120 | timer | operationalNumber("KONO_WORKFLOW_STALE_MS") |
| toolbox/workflow.ts:121 | duration | last_update_age_ms: age === null \|\| age < 0 ? null : age |
| toolbox/workflow.ts:121 | duration | stale_after_ms: operationalNumber("KONO_WORKFLOW_STALE_MS") |
| toolbox/workflow.ts:121 | timer | operationalNumber("KONO_WORKFLOW_STALE_MS") |
| toolbox/workspace-semantic.ts:10 | duration | timeoutMs: 60000 |
| ui/boost-profiles.js:38 | timer | setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_boost_profiles_1') ?? 1000)) |
| ui/boot.js:4 | timer | setTimeout(() => { if (wsp.open && wspSupported()) wspShow(true); else { wsp.open = false; globalThis.wspKit?.boot?.(); } }, 0) |
| ui/boot.js:12 | timer | setInterval(() => { if (!document.hidden) ping().catch(() => {}); }, (globalThis.konoTiming?.('timing_boot_1') ?? 60_000)) |
| ui/boot.js:53 | timer | setTimeout(() => banner.remove(), (globalThis.konoTiming?.('timing_boot_2') ?? 8000)) |
| ui/chat-complete.js:82 | timer | setInterval(() => { if (epoch !== chatGeneration \|\| !k.live) { clearInterval(activityTimer); return; } const node = el.querySelector('.chat-activity'); if (node) node.textContent = chatActivityText(activity, performance.now()); }, (globalThis.konoTiming?.('timing_chat_complete_1') ?? 1000)) |
| ui/chat-deadlines.js:5 | duration | age = Math.max(0, now - snapshot.at) |
| ui/chat-parallel.js:66 | timer | setInterval(() => { if (epoch === chatGeneration) renderParJobs(jobs); }, (globalThis.konoTiming?.('timing_chat_parallel_1') ?? 500)) |
| ui/chat-persistence.js:68 | timer | setTimeout(() => putConv(copy), (globalThis.konoTiming?.('timing_chat_persistence_1') ?? 600)) |
| ui/core-markdown.js:151 | timer | setTimeout(() => { button.classList.remove("copied"); if (prior) button.setAttribute("aria-label", prior); }, (globalThis.konoTiming?.('timing_core_markdown_1') ?? 1800)) |
| ui/core.js:74 | timer | setTimeout(() => t.hidden = true, bad ? (globalThis.konoTiming?.('timing_toast_error') ?? 6000) : (globalThis.konoTiming?.('timing_toast_success') ?? 3000)) |
| ui/core.js:91 | duration | deadline = AbortSignal.timeout((preferences.timeout \|\| 1800) * 1000) |
| ui/core.js:91 | timer | AbortSignal.timeout((preferences.timeout \|\| 1800) * 1000) |
| ui/core.js:136 | timer | setTimeout(() => idle.abort(error()), seconds * 1000) |
| ui/core.js:140 | duration | timeout: false |
| ui/editor-adorn.js:93 | duration | debounce = null |
| ui/editor-adorn.js:298 | timer | setTimeout(redecorate, 120) |
| ui/editor-adorn.js:305 | timer | setTimeout(redecorate, 120) |
| ui/editor-completion.js:13 | duration | deadline = null |
| ui/editor-completion.js:82 | timer | setTimeout(() => failed('Suggestions timed out. Try again.'), (globalThis.konoTiming?.('timing_editor_completion_1') ?? 30000)) |
| ui/improvement-io.js:41 | timer | setTimeout(() => done(new Error('Candidate validation timed out')), (globalThis.konoTiming?.('timing_improvement_io_1') ?? 30000)) |
| ui/improvement-loop.js:22 | timer | setInterval(improvementTick, (globalThis.konoTiming?.('timing_improvement_loop_1') ?? 1000)) |
| ui/improvement-view.js:38 | duration | wait = running ? '' : improvementWaitReason() |
| ui/improvement-view.js:100 | timer | setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_improvement_view_1') ?? 1000)) |
| ui/library-forge.js:123 | timer | setTimeout(() => { const s = fgpParse(); if (s && fgpCompatible(s)) { if (fgpMode !== "controls") fgpSetMode("controls"); fgpRenderRows(s); } else if (s) fgpSetMode("advanced"); }, (globalThis.konoTiming?.('timing_library_forge_1') ?? 350)) |
| ui/library.js:276 | timer | setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_library_1') ?? 4000)) |
| ui/media.js:49 | timer | setTimeout(r, ms) |
| ui/models-picker.js:43 | timer | setTimeout(() => { if (!$(".model-picker").contains(document.activeElement)) closeModelResults(); }, 0) |
| ui/pixel-capture.js:20 | timer | setTimeout(() => reject(new Error('Capture frame timed out')), (globalThis.konoTiming?.('timing_pixel_capture_1') ?? 4000)) |
| ui/preferences.js:88 | duration | timeout: { label: "Other request timeout (seconds)", hint: "Total time limit for non-chat requests. Matches the server shared run wall budget (KONO_RUN_WALL_BUDGET_MS, 1800s by default) so the browser never kills a request the server would still run. Chat streams use the inactivity timeout below instead of a wall clock.", default: 1800, min: 10, max: 1800 } |
| ui/tools-examples.js:101 | duration | age: "36" |
| ui/tools-examples.js:104 | duration | age: { type: "integer" } |
| ui/tools-examples.js:197 | duration | wait_ms: 6000 |
| ui/tools.js:117 | duration | epoch_ms: 1793800800000 |
| ui/traces-viz.js:103 | duration | dur_ms: (s.end ?? Date.now()) - s.start |
| ui/traces-viz.js:112 | duration | dur_ms: r.dur |
| ui/traces.js:6 | duration | timeout: "var(--warn)" |
| ui/ui2-nav.js:25 | duration | settle = () => { goBase(v); syncNav(); requestAnimationFrame(() => { annotate(document); jumpState(); }); } |
| ui/ui2.js:38 | timer | setTimeout(() => progBar.classList.add("on"), (globalThis.konoTiming?.('timing_ui2_1') ?? 240)) |
| ui/viz-frame.js:139 | timer | setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_viz_frame_1') ?? 2000)) |
| ui/workspace-analyze.js:187 | timer | setTimeout(() => reject(new Error("Rename analysis timed out.")), (globalThis.konoTiming?.('timing_workspace_analyze_1') ?? 30000)) |
| ui/workspace-analyze.js:364 | timer | setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_workspace_analyze_2') ?? 4000)) |
| ui/workspace-console.js:74 | timer | setTimeout(wspAutoFix, wsp.fixDelay ?? (globalThis.konoTiming?.('timing_autofix_delay') ?? 700)) |
| ui/workspace-console.js:147 | timer | setTimeout(wspReport, wsp.repDelay ?? (globalThis.konoTiming?.('timing_report_delay') ?? 1500)) |
| ui/workspace-console.js:161 | timer | setTimeout(() => wspCheck(), wsp.chkDelay ?? (globalThis.konoTiming?.('timing_check_delay') ?? 600)) |
| ui/workspace-console.js:197 | timer | setTimeout(r, wsp.settleMs ?? (globalThis.konoTiming?.('timing_preview_settle') ?? 900)) |
| ui/workspace-console.js:278 | timer | setTimeout(() => { if (!inp.value.trim()) { inp.value = draft; store.set("draft", draft); autosize(inp); } }, 0) |
| ui/workspace-kit-harvest.js:194 | timer | setTimeout(() => kitAskAboutFile(), (globalThis.konoTiming?.('timing_workspace_kit_harvest_1') ?? 120)) |
| ui/workspace-kit-recipes.js:29 | timer | setTimeout(() => { kit.pendingEval.delete(id); replAppend("err", "✕ evaluation timed out — reload the preview and try again"); resolve(); }, (globalThis.konoTiming?.('timing_workspace_kit_recipes_1') ?? 4000)) |
| ui/workspace-kit-tools.js:47 | duration | wait_ms: (globalThis.konoTiming?.('timing_manual_debug_wait') ?? 4000) |
| ui/workspace-kit-tools.js:62 | duration | poll = setInterval(() => wspRunnerTick(true), (globalThis.konoTiming?.('timing_workspace_kit_tools_1') ?? 1200)) |
| ui/workspace-kit-tools.js:62 | timer | setInterval(() => wspRunnerTick(true), (globalThis.konoTiming?.('timing_workspace_kit_tools_1') ?? 1200)) |
| ui/workspace-kit-tools.js:64 | duration | timeout_ms: 30000 |
| ui/workspace-kit-tools.js:275 | timer | setTimeout(() => $("#gh-repo")?.scrollIntoView({ block: "center", behavior: "smooth" }), (globalThis.konoTiming?.('timing_workspace_kit_tools_2') ?? 250)) |
| ui/workspace-kit-wiring.js:96 | timer | setTimeout(() => { holdFired = true; kitFileMenu(b.dataset.p); }, (globalThis.konoTiming?.('timing_workspace_kit_wiring_1') ?? 480)) |
| ui/workspace-kit.js:106 | timer | setTimeout(kitSync, (globalThis.konoTiming?.('timing_workspace_kit_1') ?? 400)) |
| ui/workspace-layout.js:125 | timer | setTimeout(() => h.removeEventListener("click", swallow, { capture: true }), 0) |
| ui/workspace-layout.js:307 | timer | setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_workspace_layout_1') ?? 4000)) |
| ui/workspace-prelude.js:175 | timer | setTimeout(fin, wsp.loadCapMs ?? (globalThis.konoTiming?.('timing_preview_load') ?? 2500)) |
| ui/workspace-prelude.js:193 | timer | setTimeout(wspBuild, (globalThis.konoTiming?.('timing_workspace_prelude_1') ?? 350)) |
| ui/workspace-runner.js:7 | timer | setTimeout(r, ms) |
| ui/workspace-runner.js:172 | duration | poll:(globalThis.konoTiming?.('timing_test_poll') ?? 50) |
| ui/workspace-runner.js:234 | timer | setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_1') ?? 10000)) |
| ui/workspace-runner.js:235 | timer | setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_2') ?? 400)) |
| ui/workspace-runner.js:237 | timer | setTimeout(() => r({ ok: false, failure: { message: "the test did not finish before the configured result deadline (a step hung, or the page never loaded the test agent)" } }), (globalThis.konoTiming?.('timing_workspace_runner_3') ?? 20000)) |
| ui/workspace-runner.js:238 | timer | setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_4') ?? 150)) |
| ui/workspace-runner.js:280 | duration | wait_ms: (globalThis.konoTiming?.('timing_runner_wait') ?? 20000) |
| ui/workspace-runner.js:297 | timer | setInterval(wspRunnerTick, (globalThis.konoTiming?.('timing_workspace_runner_5') ?? 900)) |
| ui/workspace-runner.js:298 | timer | setTimeout(() => wspRunnerTick(true), (globalThis.konoTiming?.('timing_workspace_runner_6') ?? 1500)) |
| ui/workspace.js:89 | timer | setInterval(() => { if (document.hidden \|\| !chatCtl \|\| wsRefreshFlight) return; if (!(wsDrawer?.classList.contains("open") \|\| (wsp.open && current === "chat"))) return; wsRefresh(true); }, (globalThis.konoTiming?.('timing_workspace_1') ?? 5000)) |

