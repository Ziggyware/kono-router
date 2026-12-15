// Toolbox contracts. Kept dependency-free so every tool module can import them
// without touching the kernel (type-only imports are erased at runtime).

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type Json = Record<string, unknown>;

export type ToolKind =
  | "web"
  | "files"
  | "memory"
  | "rag"
  | "vector"
  | "clipboard"
  | "task"
  | "compute"
  | "data"
  | "text"
  | "time"
  | "crypto"
  | "mesh";

/** Scope of a live delegation token (Packet 2). The token itself carries
 *  only an id + MAC; the scope lives in its KV row. `depth` is always 1:
 *  a delegated request never nests. */
export interface DelegationScope {
  tokenId: string;
  namespace: string;
  /** Canonical tool names the delegation may call. Empty = no tools. */
  roleToolList: string[];
  depth: number;
  kind: "subagent" | "specialist";
}

/** Runtime capabilities. Everything a tool needs from the outside world is
 *  injected, which keeps every tool testable with a stub fetch and a memory
 *  store — and keeps the kernel free of ambient I/O. */
export interface ToolCaps {
  /** Durable store; absent means the in-isolate memory store. */
  kv?: Deno.Kv;
  /** Tenant / conversation scope. Sanitised by the caller before it lands here. */
  namespace?: string;
  /** Injected fetch so tests never touch the network. */
  fetch?: typeof fetch;
  /** Run a sub-agent (a full tool-using completion in the same session).
   *  Absent inside a sub-agent: teams do not nest. */
  subagent?: (task: SubagentTask, signal: AbortSignal) => Promise<SubagentResult>;
  /** The requesting client runs app_test jobs in a browser (it said so with kono_runner). */
  runner?: boolean;
  /** Ask a specialist AI a question (streaming internally) and return the text response. */
  specialist?: (req: SpecialistRequest, signal: AbortSignal) => Promise<SpecialistResult>;
  /** Live delegation scope for this request, when it bears a valid token.
   *  Absent for ordinary (non-delegated) requests. */
  delegation?: DelegationScope;
  /** Canonical tool names this request may execute. Set only for delegated
   *  requests, from the token row's role list; the execution layer refuses
   *  anything outside it. Absent means "no delegation scope". */
  allowedTools?: string[];
}

export interface SubagentTask { role: string; task: string; model?: string; rounds?: number; /** Task-board id this agent owns; its status is settled from the report. */ taskId?: string; /** Wall-clock cap for this agent, ms. */ timeoutMs?: number; /** Pre-minted delegation token to run under. When absent the runner mints a fresh token per delegation and revokes it when the run ends. */ delegationToken?: string }
export interface SubagentReport {
  /** Workspace paths the agent changed (or read, for read-only roles). */
  files?: string[];
  /** Verification the agent actually ran, in its own words. */
  checks?: string[];
  /** Anything unfinished or blocked. */
  open?: string[];
  /** The agent's own claim that its assignment is complete. */
  done?: boolean;
}
export interface SubagentResult { role: string; ok: boolean; content: string; model?: string; tool_rounds?: number; tools?: string[]; ms: number; error?: string; taskId?: string; report?: SubagentReport }

export interface SpecialistRequest {
  /** Description of the specialist to consult (e.g. "SQL performance expert", "security reviewer"). */
  specialist: string;
  /** The question/prompt to ask the specialist. */
  prompt: string;
  /** Optional model/lane override. */
  model?: string;
  /** Optional max tokens for the response. */
  maxTokens?: number;
  /** Pre-minted delegation token to run under. When absent the runner mints a fresh token per delegation and revokes it when the call ends. */
  delegationToken?: string;
}
export interface SpecialistResult {
  ok: boolean;
  specialist: string;
  prompt: string;
  response: string;
  model?: string;
  ms: number;
  error?: string;
}

export interface ToolContext {
  signal: AbortSignal;
  now: number;
  deadlineMs: number;
  /** Router-injected data (skill snapshot, catalog…). */
  locals: Json;
  caps?: ToolCaps;
  /** Span hook so tool executions show up in the trace waterfall. */
  event?: (name: string, attrs?: Json) => void;
}

export interface ToolSpec {
  /** Canonical id: `^[a-z0-9_]{1,64}$` (valid on every vendor wire). */
  name: string;
  description: string;
  /** JSON Schema (2020-12 subset) for the arguments object. */
  parameters: Json;
  kind: ToolKind;
  aliases?: string[];
  /** Argument-name synonyms models reach for (e.g. oldpath → from), renamed before validation. */
  argAliases?: Record<string, string>;
  /** Pure function of its arguments and the injected store — cacheable. */
  deterministic?: boolean;
  /** Read-only verification/observer (ws_check, app_debug, app_test): its
   *  result is a function of the current world, so an exact repeat while
   *  no mutating call has succeeded since replays the settled result
   *  instead of re-running (no forced fresh build/probe when nothing
   *  changed), and the call itself never counts as a world change. */
  observes?: boolean;
  /** For `observes` tools: is this result final for the current world, or
   *  still pending external state (e.g. app_debug runtime unverified)?
   *  Pending results may re-run a bounded number of times to collect the
   *  external state, then replay like settled ones. Default: settled. */
  observesSettled?: (result: unknown) => boolean;
  /** For `observes` tools: project arguments to the part that determines
   *  the result, dropping pacing knobs (wait_ms, timeout_ms, limit) so a
   *  repeat with a different wait still keys as the same unchanged call. */
  unchangedArgs?: (args: Json) => unknown;
  /** Safe to run concurrently with other parallelizable calls in the same
   *  round. MARKING RULE: mark only read-only / idempotent tools whose
   *  result cannot depend on another call in the batch having run first
   *  (web_search, fs_read, rag_search, calculate…). Anything that mutates
   *  tenant state, depends on call order, or multiplexes read+write ops
   *  behind one name (http_request, task, clipboard) stays unmarked and
   *  acts as a serial barrier. Default false. Forged/dynamic tools are
   *  never parallelizable — operator code may touch kv/fetch. */
  parallelizable?: boolean;
  /** Requires the admin secret to execute over HTTP. */
  admin?: boolean;
  /** Created at runtime by the forge (persisted in KV, not from source). */
  dynamic?: boolean;
  timeoutMs?: number;
  run: (args: Json, ctx: ToolContext) => unknown;
}
