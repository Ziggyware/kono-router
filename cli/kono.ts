#!/usr/bin/env -S deno run --allow-net --allow-env
/** kono — test CLI for a KONO router. Zero deps, env-only config:
 *  KONO_URL (default https://kono-router.onrender.com), KONO_KEY,
 *  KONO_ADMIN_SECRET (never printed). --json on every command;
 *  transient 502/503/504/429 retry with backoff. */
// deno-lint-ignore-file no-explicit-any
import { fmtMs, formatStreamRow, percentile, table, trunc } from "./format.ts";
export { fmtMs, formatStreamRow, percentile, table } from "./format.ts";
type Json = Record<string, any>;
export interface Config { url: string; key?: string; admin?: string }
export interface Parsed { command: string; positional: string[]; flags: Map<string, string | true> }
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_URL = "https://kono-router.onrender.com";
const TRANSIENT = new Set([429, 502, 503, 504]);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function configFromEnv(env: Record<string, string | undefined>): Config {
  return {
    url: (env.KONO_URL || DEFAULT_URL).replace(/\/+$/, ""),
    key: env.KONO_KEY || undefined,
    admin: env.KONO_ADMIN_SECRET || undefined,
  };
}

/** Parse argv: first bare word is the command; --flag value / --flag. */
export function parseArgs(argv: string[]): Parsed {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  let command = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--") && VALUE_FLAGS.has(a.slice(2))) {
        flags.set(a.slice(2), argv[++i]);
      } else flags.set(a.slice(2), true);
    } else if (!command) command = a;
    else positional.push(a);
  }
  return { command: command || "help", positional, flags };
}
const VALUE_FLAGS = new Set(["model", "lane", "limit", "n", "url", "timeout"]);
const flagStr = (p: Parsed, name: string) => {
  const v = p.flags.get(name);
  return typeof v === "string" ? v : undefined;
};
const flagNum = (p: Parsed, name: string, dflt: number) => {
  const n = Number(flagStr(p, name));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
};

/** Error with a named cause, never a bare status or raw HTML page. */
export class KonoError extends Error {
  constructor(readonly kind: string, message: string, readonly status?: number) {
    super(message);
  }
}
export function classifyHttp(status: number, bodyText: string, contentType = ""): KonoError {
  const html = /text\/html/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(bodyText);
  if (status === 401 || status === 403) {
    return new KonoError("auth", `auth rejected (HTTP ${status}) — check KONO_KEY / KONO_ADMIN_SECRET match the server`, status);
  }
  if (TRANSIENT.has(status) || html) {
    return new KonoError("host_restarting",
      `host restarting or rate-limited (HTTP ${status}${html ? ", HTML edge page" : ""}) — deploy/cold-start; retry in a few seconds`, status);
  }
  let detail = bodyText.slice(0, 200).replace(/\s+/g, " ").trim();
  try {
    const j = JSON.parse(bodyText);
    detail = j?.error?.message ?? j?.message ?? detail;
  } catch { /* keep text */ }
  return new KonoError("http", `HTTP ${status}: ${detail || "no body"}`, status);
}
const isHtml = (text: string, ct = "") =>
  /text\/html/i.test(ct) || /^\s*<(?:!doctype|html)/i.test(text);

export interface ClientDeps { fetchFn?: FetchFn; sleepFn?: (ms: number) => Promise<void>; retries?: number }

export class Client {
  private fetchFn: FetchFn;
  private sleepFn: (ms: number) => Promise<void>;
  private retries: number;
  constructor(readonly cfg: Config, deps: ClientDeps = {}) {
    this.fetchFn = deps.fetchFn ?? ((u, i) => fetch(u, i));
    this.sleepFn = deps.sleepFn ?? sleep;
    this.retries = deps.retries ?? 4;
  }
  headers(admin = false): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.cfg.key) h.authorization = `Bearer ${this.cfg.key}`;
    if (admin && this.cfg.admin) h["x-admin-secret"] = this.cfg.admin;
    return h;
  }
  /** One HTTP round-trip with transient retry; returns parsed JSON. */
  async request(path: string, opts: { method?: string; body?: unknown; admin?: boolean; timeoutMs?: number } = {}): Promise<{ data: any; ms: number; status: number }> {
    const started = performance.now();
    let lastErr: KonoError | undefined;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) await this.sleepFn(Math.min(15_000, 1000 * 2 ** (attempt - 1)));
      let res: Response;
      try {
        res = await this.fetchFn(this.cfg.url + path, {
          method: opts.method ?? "GET",
          headers: this.headers(opts.admin),
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
        });
      } catch (e) {
        lastErr = new KonoError("unreachable",
          `cannot reach ${this.cfg.url} (${e instanceof Error ? e.name : "network error"}) — host down, cold-starting, or KONO_URL wrong`);
        continue;
      }
      const text = await res.text();
      const ct = res.headers.get("content-type") ?? "";
      if (res.ok && !isHtml(text, ct)) {
        try { return { data: text ? JSON.parse(text) : {}, ms: performance.now() - started, status: res.status }; }
        catch { throw new KonoError("wrong_shape", `HTTP ${res.status} but body is not JSON — wrong service at KONO_URL?`, res.status); }
      }
      // A 200 HTML page is the edge/WAF, not KONO: wrong_shape, retryable.
      lastErr = res.ok
        ? new KonoError("wrong_shape", `HTTP ${res.status} returned HTML instead of JSON (edge/WAF page) — retrying`, res.status)
        : classifyHttp(res.status, text, ct);
      if (!TRANSIENT.has(res.status) && lastErr.kind !== "wrong_shape") throw lastErr;
    }
    throw lastErr ?? new KonoError("unreachable", `cannot reach ${this.cfg.url}`);
  }
  /** Streaming chat. onEvent sees stream_attempt / failover / delta frames. */
  async chat(prompt: string, opts: {
    model?: string; timeoutMs?: number;
    onEvent?: (ev: Json) => void;
  } = {}): Promise<{ answer: string; ms: number; ttftMs: number | null; events: Json[]; model?: string }> {
    const started = performance.now();
    let lastErr: KonoError | undefined;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) await this.sleepFn(Math.min(15_000, 1000 * 2 ** (attempt - 1)));
      let res: Response;
      try {
        res = await this.fetchFn(`${this.cfg.url}/v1/chat/completions`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({
            model: opts.model ?? "free:auto", stream: true,
            messages: [{ role: "user", content: prompt }],
          }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 300_000),
        });
      } catch (e) {
        lastErr = new KonoError("unreachable", `cannot reach ${this.cfg.url} (${e instanceof Error ? e.name : "network error"})`);
        continue;
      }
      const ct = res.headers.get("content-type") ?? "";
      if (!res.ok || isHtml("", ct)) {
        const text = await res.text().catch(() => "");
        lastErr = res.ok
          ? new KonoError("wrong_shape", "chat returned HTML instead of an SSE stream (edge/WAF page)", res.status)
          : classifyHttp(res.status, text, ct);
        if (!TRANSIENT.has(res.status) && lastErr.kind !== "wrong_shape") throw lastErr;
        continue;
      }
      if (!res.body) throw new KonoError("wrong_shape", "chat response has no body to stream");
      const events: Json[] = [];
      let answer = "", model: string | undefined, ttftMs: number | null = null;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const handle = (line: string) => {
        if (!line.startsWith("data:")) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        let j: any;
        try { j = JSON.parse(payload); } catch { return; }
        if (j.model) model = j.model;
        if (j.kono?.type === "stream_attempt" || j.kono?.type === "failover") {
          events.push(j.kono);
          opts.onEvent?.(j.kono);
          return;
        }
        const delta = j.choices?.[0]?.delta;
        const piece = delta?.content ?? "";
        if (piece) {
          if (ttftMs === null) ttftMs = performance.now() - started;
          answer += piece;
          opts.onEvent?.({ type: "delta", text: piece });
        }
        if (j.error) {
          const msg = j.error.message ?? JSON.stringify(j.error).slice(0, 300);
          throw new KonoError("provider_exhausted", `chat error frame: ${msg}`);
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          handle(buf.slice(0, nl).trim());
          buf = buf.slice(nl + 1);
        }
      }
      if (buf.trim()) handle(buf.trim());
      if (!answer && !events.some((e) => e.state === "complete" || e.state === "winner")) {
        throw new KonoError("wrong_shape", "stream ended with no content — provider returned the wrong shape of data");
      }
      return { answer, ms: performance.now() - started, ttftMs, events, model };
    }
    throw lastErr ?? new KonoError("unreachable", `cannot reach ${this.cfg.url}`);
  }
}

interface Ctx { client: Client; json: boolean; out: (s: string) => void }
const emit = (ctx: Ctx, data: unknown, text: string) =>
  ctx.out(ctx.json ? JSON.stringify(data, null, 2) : text);
const modelFor = (p: Parsed) => flagStr(p, "model") ?? (flagStr(p, "lane") ? `free:${flagStr(p, "lane")}` : undefined);

async function cmdHealth(ctx: Ctx): Promise<number> {
  const lite = await ctx.client.request("/health?lite=1");
  const full = await ctx.client.request("/health").catch(() => null);
  const d = lite.data, f = full?.data ?? {};
  const data = { url: ctx.client.cfg.url, lite: d, full: f, latency_ms: Math.round(lite.ms) };
  const lanes = ["fast", "smart", "code", "reasoning", "tools"]
    .map((l) => {
      const top = f[`current_best_${l}`]?.[0];
      return top ? `  ${l.padEnd(10)} ${top.providerId ?? top.provider_id ?? ""}/${top.modelId ?? top.model_id ?? ""}` : "";
    }).filter(Boolean);
  emit(ctx, data, [
    `KONO ${ctx.client.cfg.url}  ok  (${fmtMs(lite.ms)})`,
    `  engine        ${d.engine ?? "?"}`,
    `  memory_mb     ${d.memory_mb ?? f.memory_mb ?? "?"}`,
    `  endpoints     ${d.coverage?.configured_endpoints ?? "?"} configured, ${d.coverage?.catalog_tuples ?? "?"} catalog tuples`,
    `  auth          ${d.security?.auth_enabled ? "on" : "off"}   admin guard ${d.security?.admin_guard_enabled ? "on" : "off"}`,
    `  cache         ${d.cache?.hits ?? 0} hits / ${d.cache?.misses ?? 0} misses`,
    ...(lanes.length ? ["  best per lane:", ...lanes] : []),
  ].join("\n"));
  return 0;
}

async function cmdChat(ctx: Ctx, p: Parsed): Promise<number> {
  const prompt = p.positional.join(" ");
  if (!prompt) throw new KonoError("usage", 'usage: kono chat "your prompt" [--model M] [--lane fast|smart|code|reasoning|tools]');
  const rows = new Map<string, Json>();
  const result = await ctx.client.chat(prompt, {
    model: modelFor(p),
    onEvent: (ev) => {
      if (ctx.json) return;
      if (ev.type === "stream_attempt") {
        const prev = rows.get(ev.attempt_id);
        rows.set(ev.attempt_id, { ...prev, ...ev, chars: Math.max(prev?.chars ?? 0, ev.chars ?? 0) });
        const row = rows.get(ev.attempt_id)!;
        const mark = ev.state === "winner" || ev.state === "complete" ? "✓"
          : ev.state === "failed" || ev.state === "lost" || ev.state === "aborted" ? `✗ ${ev.kind ?? ev.state}` : "…";
        ctx.out(`[${ev.provider}/${ev.model}] ${formatStreamRow(row)} ${mark}`);
      } else if (ev.type === "failover") {
        ctx.out(`failover ${ev.failovers ?? ""}: ${ev.provider} (${ev.kind}) → next provider`);
      }
    },
  });
  emit(ctx, { answer: result.answer, model: result.model, ms: Math.round(result.ms), ttft_ms: result.ttftMs && Math.round(result.ttftMs), events: result.events },
    `\n${result.answer}\n\n— ${result.model ?? "model?"}  ttft ${result.ttftMs ? fmtMs(result.ttftMs) : "?"}  total ${fmtMs(result.ms)}`);
  return 0;
}

async function cmdProviders(ctx: Ctx, p: Parsed): Promise<number> {
  const limit = flagNum(p, "limit", 25);
  const { data } = await ctx.client.request(`/v1/providers/scoreboard?limit=${limit}`, { admin: true });
  const rows = (data.rows ?? []).map((r: any) => [
    trunc(r.endpoint, 22), trunc(r.model, 34), Number(r.score ?? 0).toFixed(3),
    String(r.samples ?? 0), r.ttft_ewma_ms ? fmtMs(r.ttft_ewma_ms) : "-",
    trunc(r.shape_verdict ?? "-", 14), trunc(r.last_failure_class ?? "-", 16),
    r.arena_rank ? `#${r.arena_rank}` : "-",
  ]);
  emit(ctx, data, [
    `providers: ${data.total_tuples ?? "?"} tuples, hedge top-${data.hedge_top_k ?? "?"}  arena: ${data.arena?.source ?? "n/a"}${data.arena?.fetched_at ? ` @ ${data.arena.fetched_at}` : ""}`,
    table(["endpoint", "model", "score", "samples", "ttft", "shape", "last failure", "arena"], rows),
  ].join("\n"));
  return 0;
}

async function cmdTools(ctx: Ctx, p: Parsed): Promise<number> {
  const { data } = await ctx.client.request("/v1/tools?include_disabled=1&schemas=0", { admin: true });
  const tools: any[] = data.data ?? [];
  const filter = p.positional[0]?.toLowerCase();
  const shown = filter ? tools.filter((t) => t.name.toLowerCase().includes(filter)) : tools;
  const rows = shown.map((t) => [
    t.name, t.parallelizable ? "parallel" : "serial",
    t.disabled ? "OFF" : "on", trunc(t.description, 72),
  ]);
  emit(ctx, data, [
    `tools: ${tools.length} (${tools.filter((t) => t.parallelizable).length} parallelizable, ${tools.filter((t) => t.disabled).length} disabled)`,
    table(["name", "mode", "state", "description"], rows),
  ].join("\n"));
  return 0;
}

async function cmdTraces(ctx: Ctx, p: Parsed): Promise<number> {
  const limit = flagNum(p, "limit", 20);
  const { data } = await ctx.client.request(`/v1/traces?limit=${limit}`, { admin: true });
  const rows = (data.data ?? []).map((t: any) => {
    const root = t.root ?? {};
    const dur = root.end && root.start ? fmtMs(root.end - root.start) : "running";
    return [
      trunc(t.id, 12), trunc(root.name ?? "trace", 24), root.status ?? "?",
      dur, `${t.spans ?? 0} spans`, t.errors ? `${t.errors} err` : "-",
      trunc(t.newestUser || root.attrs?.["kono.descriptor"] || "", 56),
    ];
  });
  emit(ctx, data, [
    `traces: ${data.total ?? rows.length} total${data.partial ? " (partial scan)" : ""}`,
    table(["id", "root", "status", "duration", "spans", "errors", "newest user"], rows),
  ].join("\n"));
  return 0;
}

async function cmdRag(ctx: Ctx, p: Parsed): Promise<number> {
  const sub = p.positional[0];
  if (sub === "pause" || sub === "resume") {
    let jobId = p.positional[1];
    if (!jobId) {
      const { data } = await ctx.client.request("/v1/rag/jobs?limit=10", { admin: true });
      const jobs: any[] = data.jobs ?? [];
      const target = jobs.find((j) => sub === "pause" ? j.status === "running" : j.status === "paused") ?? jobs[0];
      if (!target) throw new KonoError("not_found", "no backfill job found to " + sub);
      jobId = target.job_id;
    }
    const { data } = sub === "pause"
      ? await ctx.client.request(`/v1/rag/jobs/${jobId}/pause`, { method: "POST", admin: true, body: {} })
      : await ctx.client.request("/v1/rag/backfill", { method: "POST", admin: true, body: { resume_job_id: jobId } });
    emit(ctx, data, `backfill ${jobId}: ${data.status ?? sub + "d"}`);
    return 0;
  }
  const [collections, jobs] = await Promise.all([
    ctx.client.request("/v1/rag/collections"),
    ctx.client.request("/v1/rag/jobs?limit=5", { admin: true }).catch((e) => ({ data: { jobs: [], error: String(e.message ?? e) } })),
  ]);
  const cols: any[] = collections.data.collections ?? [];
  const jobRows: any[] = jobs.data.jobs ?? [];
  emit(ctx, { collections: collections.data, jobs: jobs.data }, [
    `rag collections: ${collections.data.count ?? cols.length}, ${collections.data.total_chunks ?? "?"} chunks`,
    table(["collection", "docs", "chunks", "chars", "embed model"],
      cols.map((c) => [c.name, String(c.docs ?? 0), String(c.chunks ?? 0), String(c.chars ?? 0), trunc(c.embed_model, 32)])),
    "",
    ...(jobRows.length
      ? ["backfill jobs:", table(["job", "status", "source", "scanned", "chunks", "memory"],
          jobRows.map((j) => [trunc(j.job_id, 13), j.status, j.current_source ?? "-", String(j.progress?.scanned ?? "-"),
            String(j.chunks_added ?? 0), j.progress?.memory_mb ? `${j.progress.memory_mb}MB` : "-"]))]
      : ["backfill jobs: none visible (admin secret set?)"]),
  ].join("\n"));
  return 0;
}

export interface SmokeCheck { name: string; ok: boolean; ms: number; detail: string }
export async function runSmoke(client: Client): Promise<SmokeCheck[]> {
  const checks: SmokeCheck[] = [];
  const run = async (name: string, fn: () => Promise<string>) => {
    const t0 = performance.now();
    try { checks.push({ name, ok: true, ms: performance.now() - t0, detail: await fn() }); }
    catch (e) {
      checks.push({ name, ok: false, ms: performance.now() - t0, detail: e instanceof Error ? e.message : String(e) });
    }
  };
  await run("health", async () => {
    const { data } = await client.request("/health?lite=1");
    if (!data.ok) throw new Error("health ok != true");
    return `memory ${data.memory_mb}MB, ${data.coverage?.catalog_tuples ?? "?"} tuples`;
  });
  await run("models", async () => {
    const { data } = await client.request("/v1/models");
    const n = data.data?.length ?? 0;
    if (!n) throw new Error("model list empty");
    return `${n} models`;
  });
  await run("chat round-trip", async () => {
    const r = await client.chat("Reply with exactly: kono-ok", { model: "free:fast" });
    if (!r.answer.trim()) throw new Error("empty answer (wrong shape?)");
    return `${trunc(r.answer, 40)} (ttft ${r.ttftMs ? fmtMs(r.ttftMs) : "?"})`;
  });
  await run("stream shape", async () => {
    const r = await client.chat("Count: 1 2 3", { model: "free:fast" });
    if (/<\s*(?:!doctype|html)/i.test(r.answer)) throw new Error("HTML surfaced as content (wrong_shape)");
    return `${r.events.length} stream events, ${r.answer.length} chars`;
  });
  await run("tool call round-trip", async () => {
    const { data } = await client.request("/v1/tools/execute", {
      method: "POST",
      body: { calls: [{ name: "calculate", arguments: { expression: "2+2" } }] },
    });
    const r = data.results?.[0];
    if (!r?.ok || Number(r.result?.value) !== 4) throw new Error(`calculate 2+2 -> ${JSON.stringify(r).slice(0, 160)}`);
    return "calculate(2+2) = 4";
  });
  await run("admin status", async () => {
    const { data } = await client.request("/v1/admin/password/status", { admin: true });
    return `configured=${data.configured} source=${data.source}`;
  });
  return checks;
}

async function cmdTest(ctx: Ctx): Promise<number> {
  const checks = await runSmoke(ctx.client);
  const failed = checks.filter((c) => !c.ok).length;
  emit(ctx, { ok: failed === 0, checks: checks.map((c) => ({ ...c, ms: Math.round(c.ms) })) },
    [...checks.map((c) => `${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(22)} ${fmtMs(c.ms).padStart(8)}  ${c.detail}`),
     failed ? `\n${failed}/${checks.length} checks failed` : `\nall ${checks.length} checks passed`].join("\n"));
  return failed ? 1 : 0;
}

async function cmdBench(ctx: Ctx, p: Parsed): Promise<number> {
  const prompt = p.positional.join(" ") || "Say hello in one short sentence.";
  const n = flagNum(p, "n", 5);
  const totals: number[] = [], ttfts: number[] = [], runs: Json[] = [];
  for (let i = 0; i < n; i++) {
    const r = await ctx.client.chat(prompt, { model: modelFor(p) });
    totals.push(r.ms);
    if (r.ttftMs !== null) ttfts.push(r.ttftMs);
    runs.push({ run: i + 1, model: r.model, ms: Math.round(r.ms), ttft_ms: r.ttftMs && Math.round(r.ttftMs), chars: r.answer.length });
    if (!ctx.json) ctx.out(`run ${i + 1}/${n}  ${r.model ?? "?"}  ttft ${r.ttftMs ? fmtMs(r.ttftMs) : "?"}  total ${fmtMs(r.ms)}`);
  }
  const stats = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return { p50: Math.round(percentile(s, 50)), p95: Math.round(percentile(s, 95)), min: Math.round(s[0] ?? 0), max: Math.round(s[s.length - 1] ?? 0) };
  };
  const total = stats(totals), ttft = stats(ttfts);
  emit(ctx, { prompt, n, total_ms: total, ttft_ms: ttft, runs },
    `\nbench n=${n}  total p50 ${fmtMs(total.p50)} p95 ${fmtMs(total.p95)} min ${fmtMs(total.min)} max ${fmtMs(total.max)}` +
    `\n             ttft  p50 ${fmtMs(ttft.p50)} p95 ${fmtMs(ttft.p95)}`);
  return 0;
}

const HELP = `kono — test CLI for a KONO router

usage: kono <command> [args] [--json]
  health                     lite+full health, memory, catalog, lanes
  chat "prompt"              streaming chat, provider stream rows, failovers
                             [--model M] [--lane fast|smart|code|reasoning|tools]
  providers [--limit N]      provider scoreboard (admin)
  tools [filter]             tool list, parallelizable marks, disabled shown
  traces [--limit N]         recent traces with descriptors (admin)
  rag                        collections + backfill job status
  rag pause|resume [job_id]  pause/resume backfill (admin)
  test                       smoke suite, exit 1 on any failure
  bench ["prompt"] [--n N]   latency percentiles

env: KONO_URL (default ${DEFAULT_URL})
     KONO_KEY, KONO_ADMIN_SECRET  (never printed)`;

export async function main(
  argv: string[],
  env: Record<string, string | undefined> = Deno.env.toObject(),
  deps: ClientDeps & { out?: (s: string) => void; err?: (s: string) => void } = {},
): Promise<number> {
  const p = parseArgs(argv);
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  if (p.command === "help" || p.flags.has("help")) { out(HELP); return 0; }
  const cfg = configFromEnv(env);
  if (flagStr(p, "url")) cfg.url = flagStr(p, "url")!.replace(/\/+$/, "");
  const ctx: Ctx = { client: new Client(cfg, deps), json: p.flags.has("json"), out };
  try {
    switch (p.command) {
      case "health": return await cmdHealth(ctx);
      case "chat": return await cmdChat(ctx, p);
      case "providers": return await cmdProviders(ctx, p);
      case "tools": return await cmdTools(ctx, p);
      case "traces": return await cmdTraces(ctx, p);
      case "rag": return await cmdRag(ctx, p);
      case "test": return await cmdTest(ctx);
      case "bench": return await cmdBench(ctx, p);
      default:
        err(`unknown command "${p.command}"\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    const kind = e instanceof KonoError ? e.kind : "error";
    const message = e instanceof Error ? e.message : String(e);
    if (ctx.json) out(JSON.stringify({ ok: false, kind, error: message }, null, 2));
    else err(`kono ${p.command}: ${message}`);
    return kind === "usage" ? 2 : 1;
  }
}

if (import.meta.main) Deno.exitCode = await main(Deno.args);
