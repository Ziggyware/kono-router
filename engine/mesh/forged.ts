import { FORGED_TOOL_PREFIX, FORGED_TTL_MS } from "../../constants.ts";
export { FORGED_TOOL_PREFIX, FORGED_TTL_MS };
/** Mesh tools, forged tools, subagents and health/model projections — see engine/mesh/*.ts. */

import { AsyncFunction, FORGED_KINDS } from "../../constants.ts";
import type { ForgedToolDef, Json } from "../../types.ts";
import { clamp as clampNum } from "../../math.ts";
import { FORGED_TOOLS, kv } from "../../state.ts";
import { listTools, normalizeToolName, registerTool, unregisterTool } from "../../tools.ts";
import type { ToolCaps, ToolContext, ToolSpec } from "../../tools.ts";
import { normalizeNamespace, SHARED_NAMESPACE, scopedKv } from "../../toolbox/store.ts";
import { httpFetch } from "../../toolbox/web/fetch.ts";
import { cleanupLineage, pickVariant, recordManualVariant, runVariantExecution, sampleArgPattern, speciationEnabled } from "../speciation.ts";




export const FORGED_CODE_MAX = 16_384;

const FORGED_KV_SEGMENT = "forged";

/** Forged-def map key: bare name for the shared fallback, composite for a
 *  namespaced def. Lookup order is always namespace-local first, then the
 *  shared fallback — never the reverse. */
export function forgedMapKey(namespace: string | undefined, name: string): string {
  const ns = normalizeNamespace(namespace);
  return ns === SHARED_NAMESPACE ? normalizeToolName(name) : `${ns}\0${normalizeToolName(name)}`;
}

/** Namespace-local def first, shared fallback second, else undefined. */
export function getForgedDef(namespace: string | undefined, name: string): ForgedToolDef | undefined {
  return FORGED_TOOLS.get(forgedMapKey(namespace, name)) ?? FORGED_TOOLS.get(normalizeToolName(name));
}

/** KV key for a def: legacy global `[prefix, name]` for shared defs (never
 *  migrated, never rewritten), `[prefix, namespace, name]` for new
 *  namespaced forges. */
export function forgedKvKey(namespace: string | undefined, name: string): string[] {
  const ns = normalizeNamespace(namespace);
  return ns === SHARED_NAMESPACE ? [FORGED_TOOL_PREFIX, normalizeToolName(name)] : [FORGED_TOOL_PREFIX, ns, normalizeToolName(name)];
}

/** Namespace a def belongs to ("shared" when the field is absent). */
export function forgedNamespace(def: ForgedToolDef): string {
  return normalizeNamespace(def.namespace);
}

/** Forged-tool runtime KV scope: `t:<caller-namespace>:forged:<toolName>` —
 *  one key part, matching the store() `t:<namespace>` convention. Forged
 *  tool DEFINITIONS are namespaced too (see forgedKvKey); only runtime
 *  state is scoped here. */
export function forgedKvScope(namespace: string, toolName: string): string {
  return `t:${namespace}:${FORGED_KV_SEGMENT}:${toolName}`;
}

/** Wrap a function so prototype-chain access cannot reach Function/Deno:
 *  a null-prototype wrapper with an explicitly undefined `constructor`,
 *  frozen. Behavior is preserved; `this` is dropped (sandboxed api
 *  functions never rely on it). */
function hardenFn<T extends (...args: never[]) => unknown>(fn: T): T {
  const wrapped = function (...args: never[]): unknown {
    return (fn as (...a: never[]) => unknown)(...args);
  };
  Object.setPrototypeOf(wrapped, null);
  Object.defineProperty(wrapped, "constructor", {
    value: undefined,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  Object.freeze(wrapped);
  return wrapped as unknown as T;
}

/** Harden a scoped-KV list iterator: its methods (and the
 *  Symbol.asyncIterator hook) are null-prototype wrappers, and `cursor`
 *  still delegates to the underlying iterator so resume works. */
function hardenListIterator<T>(it: Deno.KvListIterator<T>): Deno.KvListIterator<T> {
  const wrapped = Object.create(null) as Record<string | symbol, unknown>;
  wrapped.next = hardenFn((...args: never[]) =>
    (it.next as (...a: never[]) => unknown)(...args));
  // The typed iterator does not declare return/throw (async generators have
  // them at runtime), so go through an untyped view.
  const anyIt = it as unknown as Record<string, unknown>;
  if (typeof anyIt.return === "function") {
    wrapped.return = hardenFn((...args: never[]) =>
      (anyIt.return as (...a: never[]) => unknown)(...args));
  }
  if (typeof anyIt.throw === "function") {
    wrapped.throw = hardenFn((...args: never[]) =>
      (anyIt.throw as (...a: never[]) => unknown)(...args));
  }
  wrapped[Symbol.asyncIterator] = hardenFn(() => wrapped);
  Object.defineProperty(wrapped, "cursor", {
    get: () => it.cursor,
    enumerable: true,
    configurable: true,
  });
  return Object.freeze(wrapped) as unknown as Deno.KvListIterator<T>;
}

/** Harden a scoped-KV atomic builder: every chained method returns the
 *  hardened builder (not the inner one), so the chain never leaks a plain
 *  function back into forged code. */
function hardenAtomic(inner: Deno.AtomicOperation): Deno.AtomicOperation {
  const builder = Object.create(null) as Record<string, unknown>;
  for (const name of ["check", "mutate", "set", "delete", "sum", "min", "max"] as const) {
    builder[name] = hardenFn((...args: never[]) => {
      (inner[name] as (...a: never[]) => unknown)(...args);
      return builder;
    });
  }
  builder.commit = hardenFn(() => inner.commit());
  return Object.freeze(builder) as unknown as Deno.AtomicOperation;
}

/** Harden a scoped KV handle: every method is a null-prototype wrapper,
 *  the object itself is frozen with a null prototype. */
function hardenKv(scoped: Deno.Kv): Deno.Kv {
  const kvObj = Object.create(null) as Record<string, unknown>;
  kvObj.get = hardenFn((...args: never[]) =>
    (scoped.get as (...a: never[]) => unknown)(...args));
  kvObj.getMany = hardenFn((...args: never[]) =>
    (scoped.getMany as (...a: never[]) => unknown)(...args));
  kvObj.set = hardenFn((...args: never[]) =>
    (scoped.set as (...a: never[]) => unknown)(...args));
  kvObj.delete = hardenFn((...args: never[]) =>
    (scoped.delete as (...a: never[]) => unknown)(...args));
  kvObj.list = hardenFn((...args: never[]) =>
    hardenListIterator((scoped.list as (...a: never[]) => Deno.KvListIterator<unknown>)(...args)));
  kvObj.atomic = hardenFn(() => hardenAtomic(scoped.atomic()));
  // watch always throws inside the scoped handle; the argument is never used.
  kvObj.watch = hardenFn(() => (scoped.watch as (...a: unknown[]) => unknown)([]));
  kvObj.enqueue = hardenFn((...args: never[]) =>
    (scoped.enqueue as (...a: never[]) => unknown)(...args));
  kvObj.close = hardenFn(() => scoped.close());
  return Object.freeze(kvObj) as unknown as Deno.Kv;
}

function normalizeFetchHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) {
    const out: Record<string, string> = {};
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
    }
    return out;
  }
  if (typeof headers === "object") {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) out[k] = String(v);
    return out;
  }
  return undefined;
}

function normalizeFetchBody(body: unknown): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (typeof body === "object") return JSON.stringify(body);
  return String(body);
}

/** Forged-tool fetch: the same SSRF guard every other tool uses
 *  (toolbox/web/fetch.ts httpFetch — guard + redirect re-guard, private
 *  network blocking, non-HTTP refusal), with GET caching scoped to the
 *  tool's own keyspace via the scoped namespace. The result is wrapped
 *  back into a Response so forged code keeps the fetch-like surface it
 *  already used. */
function buildForgedFetch(
  ctx: ToolContext,
  toolName: string,
  namespace: string,
): (input: unknown, init?: Record<string, unknown>) => Promise<Response> {
  const scopedCaps: ToolCaps = {
    ...ctx.caps,
    // httpFetch caches GETs under store(caps) → `t:<namespace>`; scoping
    // the namespace puts that cache inside the tool's own keyspace.
    namespace: `${namespace}:${FORGED_KV_SEGMENT}:${toolName}`,
    kv: ctx.caps?.kv,
  };
  const fetchFn = async (input: unknown, init?: Record<string, unknown>): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input !== null && typeof input === "object" && "url" in (input as Record<string, unknown>)
      ? String((input as Record<string, unknown>).url)
      : String(input);
    const reqInit = init ?? {};
    let signal = ctx.signal;
    if (reqInit.signal instanceof AbortSignal) {
      signal = AbortSignal.any([ctx.signal, reqInit.signal]);
    }
    const fetched = await httpFetch(url, {
      method: typeof reqInit.method === "string" ? reqInit.method : "GET",
      headers: normalizeFetchHeaders(reqInit.headers),
      body: normalizeFetchBody(reqInit.body),
    }, { ...ctx, caps: scopedCaps, signal });
    const status = fetched.status >= 200 && fetched.status <= 599 ? fetched.status : 502;
    const body = status === 204 || status === 304 ? null : fetched.body as unknown as BodyInit;
    return new Response(body, { status, headers: fetched.headers });
  };
  return hardenFn(fetchFn);
}

/** Build the `api` object a forged body sees. `kv` is scoped to the
 *  tool's own keyspace, `fetch` is SSRF-guarded, and every function on
 *  the surface is a frozen null-prototype wrapper so `.constructor`
 *  cannot reach Function/Deno. The api object itself is frozen with a
 *  null prototype.
 *
 *  Known residual (needs a real VM/worker sandbox, not this packet):
 *  `({}).constructor.constructor` inside forged code can still reach
 *  Function, as can `.constructor` on any exposed class instance (e.g.
 *  `api.signal`). See CHANGES.md. */
function buildForgedApi(toolName: string, ctx: ToolContext): Record<string, unknown> {
  const namespace = ctx.caps?.namespace ?? "shared";
  const rawKv = ctx.caps?.kv;
  const api = Object.create(null) as Record<string, unknown>;
  api.now = ctx.now;
  api.signal = ctx.signal;
  api.deadlineMs = ctx.deadlineMs;
  api.namespace = namespace;
  api.kv = rawKv ? hardenKv(scopedKv(rawKv, [forgedKvScope(namespace, toolName)])) : undefined;
  api.fetch = buildForgedFetch(ctx, toolName, namespace);
  api.locals = ctx.locals;
  api.event = ctx.event
    ? hardenFn((...args: never[]) => (ctx.event as (...a: never[]) => unknown)(...args))
    : undefined;
  return Object.freeze(api);
}





/** Text-like argument names forged bodies almost always treat as strings
 *  (`const t = args.text; t.split(...)`). Models regularly pass these as
 *  an array of lines/paragraphs, a {text|content|value} wrapper, or a
 *  bare number — which crashed such bodies with
 *  "t.split is not a function" (simple_summarizer). Coerce those shapes
 *  to the string the body expects before it runs; every other argument
 *  is passed through untouched. Schema-declared string properties get
 *  the same treatment whatever their name. */
const TEXT_ARG_KEYS = new Set([
  "text", "input", "content", "body", "prompt", "query", "document",
  "source", "summary", "message", "code",
]);

function coerceTextValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(coerceTextValue).join("\n");
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["text", "content", "value", "body", "input", "message"]) {
      if (typeof obj[key] === "string") return obj[key];
    }
    try { return JSON.stringify(value) ?? ""; } catch { return String(value); }
  }
  return String(value);
}

export function normalizeForgedArgs(args: Json, parameters?: Json): Json {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const props = (parameters as { properties?: Record<string, { type?: unknown }> } | undefined)?.properties;
  let out: Json | null = null;
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value === "string") continue;
    const declaredString = props?.[key]?.type === "string";
    if (!declaredString && !TEXT_ARG_KEYS.has(key.toLowerCase())) continue;
    out ??= { ...(args as Record<string, unknown>) } as Json;
    (out as Record<string, unknown>)[key] = coerceTextValue(value);
  }
  return out ?? args;
}

/** Compile a function body into a ToolSpec.run. The body receives `args`
 *  (the schema-validated arguments object) and `api`; its return value is
 *  the tool result. Throws on a syntax error, so an unparseable body can
 *  never register. `toolName` scopes the runtime api: the tool's KV
 *  keyspace is `t:<namespace>:forged:<toolName>` and its fetch cache
 *  lands in the same scope. */
export function compileForgedRun(code: string, toolName = "unknown"): (args: Json, ctx: ToolContext) => Promise<unknown> {
  // No "eval" parameter and no strict-mode prelude: `eval` is an illegal
  // binding name in strict mode, and the AsyncFunction constructor would
  // reject the whole body before a line of tool code runs.
  const factory = new AsyncFunction(
    "args", "api", "Deno", "process", "globalThis", "self", "window", "Function",
    code,
  );
  return async (args: Json, ctx: ToolContext) => {
    const api = buildForgedApi(toolName, ctx);
    return await factory(args, api, undefined, undefined, undefined, undefined, undefined, undefined);
  };
}





/** Built-in names and aliases belong to the router, including during hydration.
 * Do not use fuzzy resolution here: unrelated forged names must remain valid. */
function assertForgedNameAvailable(name: string): void {
  const builtin = listTools().find((t) => !t.dynamic &&
    [t.name, ...(t.aliases ?? [])].some((n) => normalizeToolName(n) === name));
  if (builtin) throw new Error(`"${name}" is reserved by built-in tool "${builtin.name}" and cannot be forged`);
}

export function validateForgedDef(input: Json, namespace?: string): ForgedToolDef {
  const name = normalizeToolName(String(input.name ?? ""));
  if (!/^[a-z0-9_]{1,64}$/.test(name)) throw new Error(`invalid tool name: ${String(input.name ?? "").slice(0, 64)}`);
  assertForgedNameAvailable(name);
  const description = String(input.description ?? "").trim();
  if (!description) throw new Error("a description is required — it is how models decide to call the tool");
  if (description.length > 1024) throw new Error("description exceeds 1024 chars");
  const parameters = (typeof input.parameters === "object" && input.parameters !== null && !Array.isArray(input.parameters))
    ? input.parameters as Json
    : { type: "object", properties: {} };
  const code = String(input.code ?? "");
  if (!code.trim()) throw new Error("code (a JavaScript function body) is required");
  if (code.length > FORGED_CODE_MAX) throw new Error(`code exceeds ${FORGED_CODE_MAX} chars`);
  compileForgedRun(code, name); // syntax gate: a body that does not parse never registers
  const now = Date.now();
  const ns = normalizeNamespace(namespace);
  return {
    name,
    description,
    parameters,
    kind: FORGED_KINDS.has(String(input.kind)) ? String(input.kind) : "compute",
    code,
    deterministic: input.deterministic === true,
    admin: input.admin === true,
    timeout_ms: input.timeout_ms === undefined ? undefined : Math.round(clampNum(Number(input.timeout_ms) || 4000, 100, 30_000)),
    // Only non-shared namespaces are recorded: absent means the shared
    // fallback, which keeps pre-packet defs byte-identical.
    ...(ns !== SHARED_NAMESPACE ? { namespace: ns } : {}),
    created_at: getForgedDef(ns, name)?.created_at ?? now,
    updated_at: now,
  };
}





export function registerForgedTool(def: ForgedToolDef): void {
  assertForgedNameAvailable(normalizeToolName(def.name));
  const ns = forgedNamespace(def);
  FORGED_TOOLS.set(forgedMapKey(ns, def.name), def);
  const ownRun = compileForgedRun(def.code, def.name);
  registerTool({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
    kind: def.kind as ToolSpec["kind"],
    deterministic: def.deterministic,
    admin: def.admin,
    timeoutMs: def.timeout_ms,
    dynamic: true,
    // Speciation wrapper: with no lineage/canaries (or speciation off) this
    // is exactly the pre-speciation path — the tool's own compiled body.
    // Otherwise a picked challenger executes instead, scored on its own
    // skill record; the plane's canonical record still observes the call.
    run: async (rawArgs: Json, ctx: ToolContext) => {
      const args = normalizeForgedArgs(rawArgs, def.parameters);
      // The executing namespace is the caller's, falling back to the def's
      // own namespace: a shared def called from namespace A runs A's
      // variants and scores A's skill record, never another namespace's.
      const execNs = normalizeNamespace(ctx.caps?.namespace);
      sampleArgPattern(def.name, args, execNs);
      if (speciationEnabled() && !def.admin) {
        const pick = pickVariant(def.name, ctx.locals, execNs);
        if (pick) return runVariantExecution(pick, args, ctx);
      }
      return ownRun(args, ctx);
    },
  }, ns);
}





/** Validate, persist and register a forged tool (create or replace).
 *  The edit joins the tool's speciation lineage as its new champion.
 *  `namespace` is the forging namespace: omitted → the shared fallback,
 *  visible to every namespace. A namespaced forge is visible only there. */
export async function forgeTool(input: Json, origin: "human" | "model" = "human", namespace?: string): Promise<ForgedToolDef> {
  const def = validateForgedDef(input, namespace);
  await kv.set(forgedKvKey(forgedNamespace(def), def.name), def);
  registerForgedTool(def);
  await recordManualVariant(def, origin).catch((e) => console.error("speciation lineage:", e));
  return def;
}





/** Remove a forged tool from the registry and KV. Built-ins are refused.
 *  Its speciation lineage goes with it — the only deletion path.
 *  With a namespace, only that namespace's def is retired (falling back
 *  to the shared def only when no namespaced def exists); without one,
 *  the shared def is retired. */
export async function retireForgedTool(nameRaw: string, namespace?: string): Promise<boolean> {
  const name = normalizeToolName(nameRaw);
  const ns = namespace === undefined ? SHARED_NAMESPACE : normalizeNamespace(namespace);
  const key = forgedMapKey(ns, name);
  const def = FORGED_TOOLS.get(key) ?? (namespace === undefined ? undefined : FORGED_TOOLS.get(name));
  if (!def) return false;
  const owner = forgedNamespace(def);
  FORGED_TOOLS.delete(forgedMapKey(owner, name));
  unregisterTool(name, owner);
  await kv.delete(forgedKvKey(owner, name));
  await cleanupLineage(name, owner).catch((e) => console.error("speciation cleanup:", e));
  return true;
}
