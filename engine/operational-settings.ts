/** Non-secret operational controls. Consumers read these when starting new work. */
export interface OperationalRule {
  name: string; label: string; description: string; group: string;
  default: number; min: number; max: number; unit: string; dependsOn?: string[];
}
const rules = new Map<string, OperationalRule>();
const startup = new Map<string, string | undefined>();
export function registerOperational(rule: OperationalRule) {
  if (rules.has(rule.name)) return;
  rules.set(rule.name, rule); startup.set(rule.name, Deno.env.get(rule.name));
}
export function operationalRules() { return [...rules.values()]; }
export function operationalStartup(name: string) { return startup.get(name); }
export function operationalNumber(name: string): number {
  const rule = rules.get(name);
  if (!rule) throw new Error(`Unknown operational setting: ${name}`);
  const raw = Deno.env.get(name);
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= rule.min ? Math.max(rule.min, Math.min(rule.max, Math.round(n))) : rule.default;
}
export const toolTimeoutKey = (name: string) => `KONO_TOOL_${name.toUpperCase()}_TIMEOUT_MS`;
export function registerToolTimeout(name: string, fallback: number) {
  registerOperational({ name: toolTimeoutKey(name), label: `${name} execution deadline`, group: `Tool · ${name}`,
    description: `Wall-clock limit for one ${name} execution, including waits. Explicit per-request timeout overrides this default; caller cancellation and the remaining chat deadline can end it earlier. Does not roll back side effects. Increase only when this tool legitimately needs longer.`,
    default: fallback, min: 1, max: 900_000, unit: 'ms', dependsOn: ['KONO_RUN_WALL_BUDGET_MS'] });
}
function ms(name: string, label: string, description: string, value: number, min: number, max: number, group: string, dependsOn?: string[]) {
  registerOperational({ name: `KONO_${name}_MS`, label, description, default: value, min, max, group, unit: 'ms', dependsOn });
}
for (const [name, label, description, value, min, max, group] of [
  ['SPECIFIC_PROBE', 'Specific endpoint admission probe', 'First usable-token probe deadline before a configured endpoint/key/model can be added. Probe output is discarded; success does not prove tool or vision capability.', 10000, 100, 60000, 'Routing · Specific endpoints'],
  ['SPECIFIC_ATTEMPT', 'Specific endpoint attempt', 'First-token attempt budget for each admitted specific endpoint before trying the next configured pair. Global and upstream deadlines may end it earlier.', 20000, 100, 180000, 'Routing · Specific endpoints'],
  ['CHAT_STATUS_INTERVAL', 'Chat deadline status interval', 'SSE deadline snapshots during quiet waits. Countdown telemetry only; never resets progress or upstream deadlines. Buffered JSON has no intermediate status frames.', 2000, 250, 10000, 'Transport'],
  ['ROUTING_HEARTBEAT', 'Routing progress heartbeat', 'Interval between routing-attempt comments while no candidate has committed. Transport liveness only; does not extend generation or first-token deadlines.', 5000, 50, 60000, 'Transport'],
  ['TRACE_HEARTBEAT', 'Trace stream heartbeat', 'Keepalive interval for the admin trace event stream; existing connections retain their scheduled interval.', 15000, 1000, 60000, 'Transport'],
  ['AGENT_HEARTBEAT', 'Agent stream heartbeat', 'Keepalive interval for agent-run event streams. Does not extend the agent deadline.', 15000, 1000, 60000, 'Transport'],
  ['UPSTREAM_ERROR_BODY', 'Error body read cap', 'Maximum time spent reading an upstream HTTP error body for diagnosis. Shorter values reduce failure latency but may omit useful diagnostics.', 1500, 50, 10000, 'Performance · Upstream'],
  ['REGISTRY_FETCH', 'Registry discovery request', 'Deadline for a single registry discovery fetch; not a chat generation deadline.', 5000, 100, 60000, 'Discovery'],
  ['PROVIDER_SYNC', 'Provider catalog request', 'Deadline for each provider synchronization request. Changes apply to the next request.', 5500, 100, 120000, 'Discovery'],
  ['CANDIDATE_PROBE', 'Candidate model probe', 'Maximum duration of the candidate discovery probe; long values can delay discovery sweeps.', 110000, 100, 300000, 'Discovery'],
  ['CANDIDATE_AUDIT', 'Candidate audit request', 'Deadline for a provider candidate audit request; independent of interactive chat caps.', 45000, 100, 180000, 'Discovery'],
  ['EMBED_REQUEST', 'Embedding request', 'Deadline for remote embeddings; the enclosing tool execution deadline may expire sooner.', 20000, 100, 120000, 'Retrieval'],
  ['TEST_RESULT_POLL', 'Test result poll interval', 'Delay between server checks for a queued browser test result. Lower values increase store traffic; the test deadline remains authoritative.', 300, 20, 2000, 'Verification · Browser runner'],
  ['RUNNER_TAKE_POLL', 'Runner job poll interval', 'Delay between checks inside the runner long-poll handler; bounded by caller wait_ms.', 750, 20, 2000, 'Verification · Browser runner'],
  ['RUNNER_PICKUP_GRACE', 'Browser runner pickup grace', 'How long app_test waits for a browser runner to pick up a queued job before reporting no_runner. 0 reports immediately when no runner is alive; the app_test timeout remains authoritative once a runner picks the job up.', 4000, 0, 30000, 'Verification · Browser runner'],
  ['PROBE_RESULT_POLL', 'Runtime probe result poll', 'Delay between server checks for a fresh browser runtime report; app_debug wait_ms remains the total limit.', 250, 20, 2000, 'Verification · Browser runner'],
  ['PROTOCOL_TASK_POLL', 'Protocol task poll', 'Delay between task status checks for agent protocol requests. Smaller values increase database reads.', 1000, 50, 10000, 'Protocols'],
  ['IMAGE_RETRY_WAIT', 'Image retry delay', 'Pause between image generation retry attempts; charged to the total image request budget.', 4000, 50, 30000, 'Images'],
  ['IMAGE_SWEEP_WAIT', 'Image provider sweep delay', 'Pause before another full image-provider sweep; charged to the total image request budget.', 1500, 50, 30000, 'Images'],
  ['PREFLIGHT_SPECIALIST', 'Specialist preflight cap', 'Time cap for optional specialist context lookup during chat setup; expiration skips optional context, never resets the chat deadline.', 1800, 50, 10000, 'Chat · Optional context'],
  ['PEER_REQUEST', 'Peer tool request', 'Deadline for one peer tool request. Parent tool cancellation can terminate it earlier.', 20000, 100, 120000, 'Tools · Peers'],
  ['PEER_CLEANUP', 'Peer session cleanup', 'Best-effort remote session deletion cap. Failure is ignored because the session also expires remotely.', 2000, 100, 10000, 'Tools · Peers'],
  ['IMAGE_OPENAI', 'OpenAI image attempt', 'Deadline per OpenAI-compatible image generation attempt; charged to the image request total.', 60000, 100, 150000, 'Images'],
  ['IMAGE_POLLINATIONS', 'Pollinations image attempt', 'Deadline per Pollinations generation request; charged to the image request total.', 45000, 100, 150000, 'Images'],
  ['IMAGE_JOB_SUBMIT', 'Image job submit', 'Deadline for submitting a queued image job; does not include subsequent status polling.', 30000, 100, 60000, 'Images'],
  ['IMAGE_JOB_STATUS', 'Image job status', 'Deadline per queued image status/result poll. Retry waits and the total request cap still apply.', 30000, 100, 60000, 'Images'],
  ['IMAGE_DOWNLOAD', 'Generated image download', 'Deadline to download generated image bytes after the provider returns a URL.', 30000, 100, 120000, 'Images'],
  ['IMAGE_TOTAL', 'Image request total budget', 'Wall-clock budget for provider sweeps and retries. A provider attempt already in flight also has its own deadline.', 150000, 1000, 150000, 'Images'],
  ['SPECIATION_GENERATE', 'Generated tool proposal', 'Maximum duration of a tool-generation proposal request; not the proposal validation budget.', 180000, 1000, 180000, 'Tools · Generation'],
  ['WORKFLOW_STEP', 'Workflow step budget', 'Maximum budget for one workflow sub-agent, also capped by remaining parent tool time. Lowering does not alter previously recorded runs.', 300000, 100, 300000, 'Tools · Agents'],
  ['EVALUATION_CASE', 'Evaluation case budget', 'Maximum budget for one evaluation sub-agent; parent tool time can expire sooner.', 120000, 100, 120000, 'Tools · Verification'],
  ['WORKFLOW_STALE', 'Workflow stale threshold', 'Age since the latest workflow update after which status is possibly stale, not proof of failure. Keep above the workflow step budget plus expected store/network grace.', 330000, 1000, 900000, 'Tools · Agents'],
  ['RUNNER_FRESH', 'Browser runner freshness', 'Maximum heartbeat age for treating a browser runner as alive. Keep above browser runner polling plus expected network jitter.', 15000, 1000, 60000, 'Verification · Browser runner'],
  ['WEB_REQUEST', 'Web fetch request', 'Default per-fetch network timeout inside web tools. Explicit HTTP tool timeout_ms overrides this; the enclosing tool deadline may expire sooner.', 20000, 250, 120000, 'Tools · Web'],
  ['WEB_SEARCH_FETCH', 'Web search request', 'Per-request timeout for search engines and search result enrichment; the overall web_search tool deadline remains authoritative.', 12000, 250, 30000, 'Tools · Web'],
  ['WEB_SEARCH_FALLBACK', 'Search fallback request', 'Per-request timeout for the fallback search source.', 10000, 250, 30000, 'Tools · Web'],
  ['CAS_RETRY_BASE', 'Store CAS retry backoff', 'Base delay multiplied by retry attempt for optimistic store conflicts. Retries remain bounded; unrelated request deadlines still apply.', 10, 1, 1000, 'Store · Retry'],
  ['CAS_RETRY_JITTER', 'Store CAS retry jitter', 'Upper bound of random jitter added to optimistic store retry delays to avoid synchronized retries.', 15, 1, 1000, 'Store · Retry'],

  ['TEAM_AGENT', 'Team member budget', 'Maximum budget per team member including the optional reviewer. Parent cancellation still applies; independent members may run concurrently.', 300000, 100, 300000, 'Tools · Agents'],
  ['PROBE_NUDGE', 'Probe re-request interval', 'How often an app_debug waiter refreshes the requested browser probe while waiting for a current report.', 1000, 50, 10000, 'Verification · Browser runner'],
  ['PROBE_HEARTBEAT_CHECK', 'Probe heartbeat check', 'How often an app_debug waiter verifies the browser is still alive. Keep below the runner freshness threshold.', 2000, 50, 10000, 'Verification · Browser runner'],
  ['PROBE_RETENTION', 'Pending probe retention', 'TTL of a newly requested browser probe. Existing stored TTLs are not rewritten. Keep above probe maximum age.', 60000, 1000, 60000, 'Verification · Browser runner'],
  ['PROBE_MAX_AGE', 'Pending probe maximum age', 'Discard probe requests older than this instead of running stale work. Keep at or below probe retention.', 45000, 1000, 60000, 'Verification · Browser runner'],
  ['CHECKPOINT_RETENTION', 'Workspace checkpoint retention', 'TTL of newly written checkpoint data and metadata. Existing TTLs do not change; lowering this reduces the recovery window. Does not delete current workspace files.', 604800000, 60000, 604800000, 'Store · Retention'],
  ['SKILL_OBSERVATION_RETENTION', 'Skill observation retention', 'TTL of newly recorded skill observations; existing records keep their expiration. Lower values reduce historical evidence.', 2592000000, 60000, 2592000000, 'Store · Retention'],
  ['PROTOCOL_RETENTION', 'Protocol response/task retention', 'TTL for newly persisted protocol tasks and response chains. Existing records are not rewritten; expiration makes old response IDs unavailable.', 86400000, 60000, 86400000, 'Store · Retention'],
  ['DECISION_RETENTION', 'Learning decision retention', 'TTL of newly saved learning decisions and feedback updates. Existing decisions keep their expiration.', 604800000, 60000, 604800000, 'Store · Retention'],
  ['FEEDBACK_MAX_AGE', 'Feedback acceptance window', 'Maximum age of a learning decision that may receive feedback. Must not exceed decision retention.', 86400000, 1000, 604800000, 'Store · Retention'],
  ['WEB_CACHE', 'Default web cache lifetime', 'TTL for cacheable web fetches without an explicit cache setting. 0 disables caching of new fetches; existing entries keep their expiration.', 900000, 0, 86400000, 'Tools · Web'],
  ['L1_REFRESH', 'Router cache refresh age', 'Age after which the in-process routing cache refreshes in the background. Not data deletion or a request timeout.', 15000, 100, 300000, 'Store · Cache freshness'],
  ['SKILL_REFRESH', 'Tool skill refresh age', 'Age before rehydrating shared tool skill records. Shorter values increase store reads.', 30000, 100, 300000, 'Store · Cache freshness'],
  ['LEARNING_REFRESH', 'Learning refresh age', 'Age before rehydrating learning cells and cached learning parameters. Shorter values increase store reads.', 30000, 100, 300000, 'Store · Cache freshness'],
  ['FORGED_REFRESH', 'Forged tool refresh age', 'Age before rehydrating forged tool definitions. New definitions may take this long to appear in another process.', 30000, 100, 300000, 'Store · Cache freshness'],
  ['SPECIATION_REFRESH', 'Tool variant refresh age', 'Age before rehydrating tool variant definitions. Not the individual probe deadline.', 30000, 100, 300000, 'Store · Cache freshness'],
  ['PROVIDER_BREAKER_OPEN', 'Provider breaker cooldown', 'Pause before a failed provider is tried again. Changing this affects newly opened breakers, not existing open-until timestamps.', 300000, 1000, 1800000, 'Discovery'],
  ['SPECIATION_PROBE', 'Tool variant probe deadline', 'Wall-clock cap per generated tool probe. Probe expectations max_ms may impose a stricter acceptance threshold.', 2000, 100, 30000, 'Tools · Generation'],

  ['HOST_FAST_BUDGET', 'Host fast budget', 'Default total host pipeline budget when the caller omits budgetMs. Separate from the chat route deadline; explicit caller budgets remain bounded by the host limit.', 60000, 2000, 1800000, 'Host · Budgets'],
  ['HOST_SMART_BUDGET', 'Host smart budget', 'Default total host pipeline budget in smart mode. Covers planning, chunks and synthesis; caller budgetMs overrides it.', 180000, 2000, 1800000, 'Host · Budgets'],
  ['HOST_CODE_BUDGET', 'Host code budget', 'Default total host pipeline budget in code mode. Covers planning, chunks and synthesis; caller budgetMs overrides it.', 300000, 2000, 1800000, 'Host · Budgets'],
  ['HOST_REASONING_BUDGET', 'Host reasoning budget', 'Default total host pipeline budget in reasoning mode. Covers planning, chunks and synthesis; caller budgetMs overrides it.', 600000, 2000, 1800000, 'Host · Budgets'],
  ['HOST_CHUNK', 'Host chunk deadline', 'Default per-chunk execution cap for the host pipeline. Explicit request limits override it within the fixed host safety ceiling; remaining host budget can expire earlier.', 45000, 500, 900000, 'Host · Budgets'],
  ['HOST_TOOL', 'Host tool deadline', 'Default tool execution cap in the host pipeline; explicit request limits and parent cancellation still apply.', 30000, 100, 900000, 'Host · Budgets'],
  ['HOST_PLAN_MINIMUM', 'Host planner minimum budget', 'Skip optional decomposition when the available planner budget is below this floor; prevents spending the whole request on an infeasible planning call.', 1200, 100, 10000, 'Host · Budgets'],
  ['IMAGE_HORDE_BUDGET', 'Horde queued image budget', 'Default polling budget after submitting a Horde image job; explicit budgetMs can override it within the existing 120000ms maximum.', 45000, 1000, 120000, 'Images'],
  ['STORE_CACHE', 'Generic tool cache lifetime', 'Default TTL when a tool cache write omits ttlMs. Existing entries retain their previous expiration.', 3600000, 1000, 86400000, 'Store · Cache freshness'],

  ['COMPILER_BUDGET', 'Agent compiler budget', 'Default total budget for agent compiler planning and execution when budgetMs is omitted. Caller values remain limited to 1000–600000ms.', 120000, 1000, 600000, 'Host · Compiler'],
  ['SQL_RETRY1', 'External KV retry 1', 'Delay before the first external SQL/KV transport retry. Four retries maximum; does not change optimistic CAS retry rules.', 100, 1, 10000, 'Store · External KV retries'],
  ['SQL_RETRY2', 'External KV retry 2', 'Delay before the second external SQL/KV transport retry. New retries read live values.', 300, 1, 10000, 'Store · External KV retries'],
  ['SQL_RETRY3', 'External KV retry 3', 'Delay before the third external SQL/KV transport retry. Higher values trade longer request waits for recovery time.', 700, 1, 10000, 'Store · External KV retries'],
  ['SQL_RETRY4', 'External KV retry 4', 'Delay before the fourth and last external SQL/KV transport retry. Exhaustion still returns the store error.', 1500, 1, 10000, 'Store · External KV retries'],

] as const) ms(name, label, description, value, min, max, group);
// --- Routing v2: one first-token SLO, three admission phases ---------------
// Registered here so the admin settings API (routes/admin-settings.ts) can
// list, validate, apply and restore them live; engine/deadline.ts remains
// the only read site (its getters re-read env on every call, so a runtime
// update applies to the next request without a restart).
registerOperational({name:'KONO_CHAT_TTFT_SLO_MS',label:'First-token SLO',description:'One wall clock for the admit → widen → sweep race to the first token. At expiry the router stops ADMITTING new provider attempts; attempts already in flight are never killed by the clock — they settle or win on their own bounds. Bounds the all-dead path end to end. The degraded answer (or a structured exhaustion naming unattempted providers under KONO_STRICT_ERRORS=1) is the terminal outcome.',default:60000,min:1,max:600000,unit:'ms',group:'Routing · Phases'});
registerOperational({name:'KONO_CHAT_PHASE_ADMIT_MS',label:'Admit phase window',description:'Length of the admit phase: only the pinned proven tuple and the intel top-K launch. After this, the machine widens to the bounded window over the ranked pool instead of waiting out a slow leader.',default:1500,min:1,max:60000,unit:'ms',group:'Routing · Phases'});
registerOperational({name:'KONO_CHAT_PHASE_WIDEN_MS',label:'Widen phase end',description:'When the widen phase ends and the full-catalog sweep (deep window) begins. Must be at least the admit window; both are bounded by the SLO further up the stack.',default:6000,min:1,max:120000,unit:'ms',dependsOn:['KONO_CHAT_PHASE_ADMIT_MS'],group:'Routing · Phases'});
registerOperational({name:'KONO_CHAT_PHASE_WIDEN_WIDTH',label:'Widen phase width',description:'Concurrent first-token attempts during the widen phase over the ranked pool. Sliding window: a candidate that settles frees its slot for the next.',default:8,min:1,max:32,unit:'attempts',group:'Routing · Phases'});
registerOperational({name:'KONO_SWEEP_WINDOW',label:'Sweep phase window',description:'Concurrent first-token attempts during the sweep phase over the full catalog (every configured endpoint is still attempted across the window). Bounded by the host connection budget; raising it does not open every endpoint at once, only the window.',default:12,min:1,max:32,unit:'attempts',group:'Routing · Phases'});
registerOperational({name:'KONO_CHAT_HEDGE_MIN_MS',label:'Hedge minimum delay',description:'Minimum adaptive delay before launching another parallel candidate once the intel k-of-n stopping rule says one is due. Smaller values spend more provider requests to cut tail latency.',default:300,min:1,max:8000,unit:'ms',dependsOn:['KONO_CHAT_HEDGE_MAX_MS'],group:'Performance · Hedges'});
registerOperational({name:'KONO_CHAT_HEDGE_MAX_MS',label:'Hedge maximum delay',description:'Maximum adaptive delay before launching another parallel candidate. Must be at least the minimum; per-attempt kill bounds and the phase windows remain authoritative.',default:1000,min:1,max:8000,unit:'ms',dependsOn:['KONO_CHAT_HEDGE_MIN_MS'],group:'Performance · Hedges'});
// --- Reliability: bench, breaker, quarantine --------------------------------
registerOperational({name:'KONO_PROVIDER_FATAL_MS',label:'Provider fatal-failure bench',description:'How long an auth / credits / WAF failure benches a whole provider (all of its tuples) in the ranked pools — those classes are properties of the credential or the edge. The exhaustive sweep still re-attempts benched providers when the ranked pool comes up empty. 0 disables the bench.',default:7200000,min:0,max:86400000,unit:'ms',group:'Reliability · Bench & breaker'});
registerOperational({name:'KONO_PROVIDER_EXHAUSTION_MS',label:'Exhaustion deadline',description:'Overall bound on provider exhaustion for one dispatch across all phases. Attempts are hedged in parallel, so real exhaustion of ~100 endpoints normally resolves in seconds; this only bounds the pathological all-hanging case.',default:900000,min:1000,max:1800000,unit:'ms',group:'Reliability · Bench & breaker'});
registerOperational({name:'KONO_TUPLE_SHAPE_QUARANTINE_MS',label:'Shape quarantine window',description:'How long a tuple whose consecutive wrong-shape/empty completions reach the strike limit is kept out of the ranked pools. The exhaustive sweep still reaches quarantined tuples; any usable success lifts both strikes and the quarantine. 0 disables.',default:600000,min:0,max:86400000,unit:'ms',group:'Reliability · Quarantine'});
registerOperational({name:'KONO_TUPLE_SHAPE_QUARANTINE_STRIKES',label:'Shape quarantine strikes',description:'Consecutive wrong-shape/empty completions for one tuple before it is quarantined from the ranked pools. Deterministic failures re-proven every round are pure quota burn; the sweep still reaches the tuple.',default:3,min:1,max:10,unit:'strikes',group:'Reliability · Quarantine'});
registerOperational({name:'KONO_CHAT_REPEAT_READ_ROUNDS',label:'Identical file-read round limit',description:'Stop an agent read loop after this many consecutive successful rounds containing only fs_read results identical to the preceding round. Ask for a final answer with tools disabled. Changed results, different pages and intervening non-read work reset the counter; each read is still fresh, not replayed from a stale cache.',default:2,min:2,max:8,group:'Chat · Tool loops',unit:'rounds'});
registerOperational({name:'KONO_TOOL_SWEEP_MIN',label:'Tool-sweep refusal threshold',description:'Refuse a round that calls this many or more DISTINCT tools when most calls carry empty or throwaway arguments ("test", "2 + 2", {}) — a smoke test of the tool list, not work on the task. None of the calls run; a second sweep ends the tool loop. 0 disables the check.',default:6,min:0,max:20,group:'Chat · Tool loops',unit:'tools'});
registerOperational({name:'KONO_TOOL_IDLE_ROUNDS',label:'Idle tool-round limit',description:'Stop the tool loop after this many consecutive rounds in which nothing new executed (every call was a replay of an unchanged result, a repeat of a failed call, or a refusal). Ask for a final answer with tools disabled. 0 disables the check.',default:3,min:0,max:12,group:'Chat · Tool loops',unit:'rounds'});
registerOperational({name:'KONO_TOOL_PARALLEL_MAX',label:'Parallel tool calls per batch',description:'Maximum parallelizable tool calls (web_search, fs_read, rag_search…) running concurrently within one round. Serial/mutating calls are barriers and never overlap. Results still return to the model in original call order.',default:8,min:1,max:32,group:'Chat · Tool loops',unit:'calls'});
registerOperational({name:'KONO_TOOL_RESULT_BYTES', label:'Actual tool result budget', description:'Maximum serialized bytes returned by one tool to the model/API. Separate from chat display limits. Explicit per-call maxResultBytes overrides this within the fixed 1 MiB safety ceiling. Large results may be truncated; use bounded file pages.', default:262144, min:256, max:1048576, group:'Chat · Tool output', unit:'bytes'});
for (const rule of [
  {name:'KONO_CHAT_TOOL_RESULT_CHARS',label:'Tool response display per call',description:'Maximum UTF-16 characters copied into chat metadata for each tool response. 0 hides response content, not status/errors. Truncation is labeled. Does not change the actual tool result sent to the model. Saved/exported chats retain already captured output; reducing this is not data erasure.',default:4000,min:0,max:64000,group:'Chat · Tool output',unit:'characters',dependsOn:['KONO_CHAT_TOOL_ROUND_CHARS']},
  {name:'KONO_CHAT_TOOL_ROUND_CHARS',label:'Tool response display per round',description:'Combined response-character budget across one tool round, consumed in call order. Later calls may show truncated/empty display copies. Must be at least the per-call budget. Limits chat metadata size, not actual model results.',default:16000,min:0,max:256000,group:'Chat · Tool output',unit:'characters',dependsOn:['KONO_CHAT_TOOL_RESULT_CHARS']},
  {name:'KONO_CHAT_ASSISTANT_INTERIM_CHARS',label:'Intermediate assistant display',description:'Maximum characters retained for an intermediate assistant message attached to a quiet tool round. 0 omits this display copy. Already-streamed assistant text is not duplicated. Actual model messages are unchanged.',default:8000,min:0,max:64000,group:'Chat · Tool output',unit:'characters'},
] satisfies OperationalRule[]) registerOperational(rule);
// Chat · History — token-budgeted transcript compaction (engine/history-compress.ts).
registerOperational({name:'KONO_HISTORY_COMPRESS',label:'Chat history compaction',description:'Enable token-budgeted chat-history compression before dispatch. Over-budget transcripts keep system prompts, the first user turn, tool-call pairs and the newest turns verbatim; older middle turns are importance-selected and summarized into a rolling digest. 0 sends the full transcript unchanged.',default:1,min:0,max:1,group:'Chat · History',unit:'0 or 1'});
registerOperational({name:'KONO_HISTORY_BUDGET_TOKENS',label:'History token budget',description:'Approximate token budget for the messages sent upstream. When the transcript exceeds it (at chat setup and before every tool round), low-importance older turns are dropped into the rolling digest until the request fits. Raise for long runs that need verbatim history.',default:40000,min:2000,max:400000,group:'Chat · History',unit:'tokens',dependsOn:['KONO_HISTORY_COMPRESS']});
registerOperational({name:'KONO_HISTORY_RECENT_TOKENS',label:'Recent history reserve',description:'Tokens of the newest conversation turns always kept verbatim during compaction, on top of system prompts and the first user turn. The recent working set protects current-round tool context; raise it for long tool runs that re-read earlier results.',default:8000,min:1000,max:100000,group:'Chat · History',unit:'tokens',dependsOn:['KONO_HISTORY_COMPRESS']});
registerOperational({name:'KONO_HISTORY_MESSAGE_TOKENS',label:'Single message cap',description:'Maximum approximate tokens kept for one message once compaction triggers; longer messages keep their head and tail with a labeled middle omission. Applies only after the transcript exceeds the history budget, so ordinary chats are untouched.',default:4000,min:500,max:100000,group:'Chat · History',unit:'tokens',dependsOn:['KONO_HISTORY_COMPRESS']});
registerOperational({name:'KONO_UPSTREAM_SILENCE_BUDGET_MS',label:'Upstream silence budget',description:'How long a committed upstream may go without emitting a byte before the tail read aborts with TIMEOUT_UPSTREAM_SILENCE (classified as a timeout). Above the first-token deadline and healthy inter-chunk gaps, below the stall checkpoint; a dead relay is cut while checkpoint+resume is still cheap.',default:30000,min:50,max:600000,unit:'ms',group:'Performance · Upstream'});
registerOperational({name:'KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS',label:'Reasoning silence budget',description:'Silence budget for reasoning-mode upstreams, which may legitimately think silently far longer than ordinary streams. Precedence: this setting, then the global silence budget, then the 90s reasoning default.',default:90000,min:50,max:600000,unit:'ms',dependsOn:['KONO_UPSTREAM_SILENCE_BUDGET_MS'],group:'Performance · Upstream'});

// Endpoint-level cool-down for network-failed providers (read via the
// deadline authority; consumers never read this directly).
registerOperational({name:'KONO_PROVIDER_COOL_MS',label:'Provider endpoint cool-down',description:'After a network-level endpoint failure (refused/timeout), skip that provider\'s remaining candidates for this long while other providers are available. Short by design: the exhaustive sweep still reaches cooled providers when nothing else remains. 0 disables.',default:2000,min:0,max:30000,unit:'ms',group:'Reliability · Bench & breaker'});
