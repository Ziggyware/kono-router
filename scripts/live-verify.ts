/**
 * Opt-in live verification against a running kono-router (local or deployed).
 *
 * Read-only probes (health, models, storage, dashboard, OpenAPI) run by
 * default. Anything that spends provider quota or mutates state — chat,
 * streaming, images, MCP tool calls, A2A tasks — is gated behind an
 * explicit KONO_LIVE_*=1 flag, and skipped probes are reported as skip,
 * never counted as pass. A degraded chat completion (HTTP 200 with
 * `kono.degraded` / `X-Kono-Degraded`) is a fail for live purposes: it
 * proves the router responded, not that an upstream served the request.
 *
 * Secrets in env (`KONO_LIVE_API_KEY`, `KONO_LIVE_ADMIN_SECRET`) are sent
 * as headers only; they and any credential-bearing URL are redacted from
 * all reported details. See docs/live-verification.md for the runbook,
 * its manual device/browser checklist, and what this cannot prove.
 */

export type ProbeStatus = "pass" | "fail" | "skip" | "warn";

export interface ProbeResult {
  name: string;
  status: ProbeStatus;
  ms?: number;
  detail: string;
}

export interface LiveConfig {
  baseUrl: string;
  apiKey?: string;
  adminSecret?: string;
  timeoutMs: number;
  model: string;
  chat: boolean;
  stream: boolean;
  images: boolean;
  protocols: boolean;
  mcpCall: boolean;
  mcpTool: string;
  mcpArgs: Record<string, unknown>;
  specificEndpoints: boolean;
  a2aTask: boolean;
}

type Env = Record<string, string | undefined>;

const LOOPBACK = /^(localhost|127\.|::1$|\[::1\]$)/i;

export function parseBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("KONO_LIVE_BASE_URL is empty");
  let url: URL;
  try { url = new URL(trimmed); } catch { throw new Error("KONO_LIVE_BASE_URL is not a valid URL"); }
  if (url.username || url.password) throw new Error("KONO_LIVE_BASE_URL must not embed credentials");
  if (url.search || url.hash) throw new Error("KONO_LIVE_BASE_URL must not carry a query or fragment");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol === "http:" && !LOOPBACK.test(host)) {
    throw new Error("KONO_LIVE_BASE_URL must use https for non-loopback hosts");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("KONO_LIVE_BASE_URL must be http (loopback) or https");
  }
  return url.toString().replace(/\/$/, "");
}

function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 30_000;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1_000 || n > 180_000) {
    throw new Error("KONO_LIVE_TIMEOUT_MS must be an integer in 1000..180000");
  }
  return n;
}

function flag(env: Env, key: string): boolean {
  const v = (env[key] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function parseConfig(env: Env): LiveConfig {
  const model = (env.KONO_LIVE_MODEL ?? "free:auto").trim();
  if (!model || model.length > 200) throw new Error("KONO_LIVE_MODEL must be 1..200 chars");
  let mcpArgs: Record<string, unknown> = {};
  if (env.KONO_LIVE_MCP_ARGS?.trim()) {
    const parsed: unknown = JSON.parse(env.KONO_LIVE_MCP_ARGS);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("KONO_LIVE_MCP_ARGS must be a JSON object");
    }
    mcpArgs = parsed as Record<string, unknown>;
  }
  return {
    baseUrl: parseBaseUrl(env.KONO_LIVE_BASE_URL ?? "http://localhost:8000"),
    apiKey: env.KONO_LIVE_API_KEY?.trim() || env.ROUTER_API_KEY?.trim() || undefined,
    adminSecret: env.KONO_LIVE_ADMIN_SECRET?.trim() || undefined,
    timeoutMs: parseTimeoutMs(env.KONO_LIVE_TIMEOUT_MS),
    model,
    chat: flag(env, "KONO_LIVE_CHAT"),
    stream: flag(env, "KONO_LIVE_STREAM"),
    images: flag(env, "KONO_LIVE_IMAGES"),
    protocols: flag(env, "KONO_LIVE_PROTOCOLS"),
    mcpCall: flag(env, "KONO_LIVE_MCP_CALL"),
    mcpTool: (env.KONO_LIVE_MCP_TOOL ?? "").trim(),
    mcpArgs,
    specificEndpoints: flag(env, "KONO_LIVE_SPECIFIC_ENDPOINTS"),
    a2aTask: flag(env, "KONO_LIVE_A2A_TASK"),
  };
}

/** Enabled probe names, in run order. Pure so tests lock the gating. */
export function probePlan(cfg: LiveConfig): string[] {
  const plan = ["health", "models", "storage", "dashboard", "openapi"];
  if (cfg.chat) plan.push("chat");
  if (cfg.stream) plan.push("stream");
  if (cfg.images) plan.push("images");
  if (cfg.protocols) plan.push("mcp-initialize", "mcp-tools-list", "a2a-agent-card");
  if (cfg.mcpCall) plan.push("mcp-tools-call");
  if (cfg.a2aTask) plan.push("a2a-task");
  if (cfg.specificEndpoints) plan.push("specific-endpoints");
  return plan;
}

export function sanitizeDetail(detail: string, secrets: Array<string | undefined>): string {
  let out = detail.replace(/\s+/g, " ").trim();
  for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  out = out.replace(/https?:\/\/[^\s"']+/gi, "[url]");
  return out.length > 300 ? `${out.slice(0, 297)}...` : out;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

export function classifyChat(body: unknown, degradedHeader: boolean): { ok: boolean; degraded: boolean; contentChars: number; reason: string } {
  const root = asRecord(body);
  const kono = asRecord(root?.kono);
  const degraded = degradedHeader || kono?.degraded === true;
  const choices = Array.isArray(root?.choices) ? root.choices : [];
  const msg = asRecord(asRecord(choices[0])?.message);
  const content = typeof msg?.content === "string" ? msg.content : "";
  if (degraded) return { ok: false, degraded: true, contentChars: content.length, reason: "degraded completion (no upstream served it)" };
  if (!content.trim()) return { ok: false, degraded: false, contentChars: 0, reason: "empty assistant content" };
  return { ok: true, degraded: false, contentChars: content.length, reason: "non-empty completion" };
}

export function classifySse(text: string): { ok: boolean; degraded: boolean; frames: number; done: boolean; contentChars: number; reason: string } {
  let frames = 0, done = false, contentChars = 0, degraded = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") { done = true; continue; }
    if (!payload) continue;
    frames++;
    try {
      const j = asRecord(JSON.parse(payload));
      if (asRecord(j?.kono)?.degraded === true) degraded = true;
      const choices = Array.isArray(j?.choices) ? j.choices : [];
      const delta = asRecord(asRecord(choices[0])?.delta);
      if (typeof delta?.content === "string") contentChars += delta.content.length;
    } catch { /* keepalive/partial frames are not content */ }
  }
  const ok = done && frames > 0 && contentChars > 0 && !degraded;
  const reason = degraded ? "degraded in-band" : !done ? "no [DONE] terminator" : frames === 0 ? "no data frames" : contentChars === 0 ? "no content deltas" : "streamed content terminated by [DONE]";
  return { ok, degraded, frames, done, contentChars, reason };
}

export function classifyImages(status: number, body: unknown): { status: ProbeStatus; reason: string } {
  const root = asRecord(body);
  const kono = asRecord(root?.kono);
  const data = Array.isArray(root?.data) ? root.data : [];
  const usable = data.some((d) => {
    const r = asRecord(d);
    return typeof r?.url === "string" && r.url.length > 0 || typeof r?.b64_json === "string" && r.b64_json.length > 0;
  });
  if (status === 200 && usable) return { status: "pass", reason: `${data.length} image(s) returned${kono?.still_processing === true ? " (partial: some backends pending)" : ""}` };
  if (status === 503 && kono?.still_processing === true) return { status: "warn", reason: "still_processing: no backend returned an image yet (503, not fabricated)" };
  return { status: "fail", reason: `unexpected image response (HTTP ${status})` };
}

export function classifyStorage(body: unknown): { backend: string; persistent: boolean; durability: string } {
  const root = asRecord(body);
  const storage = asRecord(root?.storage) ?? root;
  return {
    backend: typeof storage?.backend === "string" ? storage.backend : "unknown",
    persistent: storage?.persistent === true,
    durability: typeof storage?.durability === "string" ? storage.durability : "unknown",
  };
}

export function summarize(results: ProbeResult[]): { pass: number; fail: number; warn: number; skip: number; exitCode: number } {
  const counts = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const r of results) counts[r.status]++;
  return { ...counts, exitCode: counts.fail > 0 ? 1 : 0 };
}

// ---------------------------------------------------------------------------
// Live runner (only executed when run directly).
// ---------------------------------------------------------------------------

async function fetchText(url: string, init: RequestInit, timeoutMs: number): Promise<{ res: Response; text: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    return { res, text: await res.text() };
  } finally { clearTimeout(timer); }
}

async function fetchStreamText(url: string, init: RequestInit, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (!res.body) return "";
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let out = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += dec.decode(value, { stream: true });
      if (out.includes("[DONE]")) { await reader.cancel().catch(() => {}); break; }
      if (out.length > 1_000_000) { await reader.cancel().catch(() => {}); break; }
    }
    return out;
  } finally { clearTimeout(timer); }
}

async function main(): Promise<number> {
  const cfg = parseConfig(Deno.env.toObject());
  const secrets = [cfg.apiKey, cfg.adminSecret];
  const results: ProbeResult[] = [];
  const planned = new Set(probePlan(cfg));
  const all = ["health", "models", "storage", "dashboard", "openapi", "chat", "stream", "images", "mcp-initialize", "mcp-tools-list", "a2a-agent-card", "mcp-tools-call", "a2a-task", "specific-endpoints"];
  for (const name of all) if (!planned.has(name)) results.push({ name, status: "skip", detail: "not enabled (see KONO_LIVE_* flags)" });

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  const base = cfg.baseUrl;

  async function probe(name: string, run: () => Promise<ProbeResult>): Promise<void> {
    const start = performance.now();
    try {
      const r = await run();
      results.push({ ...r, ms: Math.round(performance.now() - start) });
    } catch (err) {
      results.push({ name, status: "fail", ms: Math.round(performance.now() - start), detail: sanitizeDetail(err instanceof Error ? err.message : String(err), secrets) });
    }
  }
  const json = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

  await probe("health", async () => {
    const { res, text } = await fetchText(`${base}/health`, { headers }, cfg.timeoutMs);
    const j = asRecord(json(text));
    const coverage = asRecord(j?.coverage);
    const tuples = typeof coverage?.catalog_tuples === "number" ? coverage.catalog_tuples : 0;
    const ok = res.status === 200 && typeof j?.engine === "string";
    return { name: "health", status: ok ? "pass" : "fail", detail: ok ? `engine=${j?.engine} catalog_tuples=${tuples}${tuples === 0 ? " (warn: empty catalog)" : ""}` : `HTTP ${res.status}` };
  });

  await probe("models", async () => {
    const { res, text } = await fetchText(`${base}/v1/models`, { headers }, cfg.timeoutMs);
    const j = asRecord(json(text));
    const data = Array.isArray(j?.data) ? j.data : [];
    const ids = data.map((d) => asRecord(d)?.id).filter((x): x is string => typeof x === "string");
    const ok = res.status === 200 && ids.length > 0 && ids.includes(cfg.model);
    return { name: "models", status: ok ? "pass" : "fail", detail: ok ? `${ids.length} model id(s), includes ${cfg.model}` : `HTTP ${res.status}, ${ids.length} ids, includes model=${ids.includes(cfg.model)}` };
  });

  await probe("storage", async () => {
    const { res, text } = await fetchText(`${base}/v1/storage/status`, { headers }, cfg.timeoutMs);
    if (res.status !== 200) return { name: "storage", status: "fail", detail: `HTTP ${res.status}` };
    const s = classifyStorage(json(text));
    // A reported backend is status info, not proof of durability: the
    // harness surfaces volatile memory loudly instead of passing it.
    return { name: "storage", status: s.persistent ? "pass" : "warn", detail: `backend=${s.backend} persistent=${s.persistent} durability=${s.durability}${s.persistent ? "" : " (VOLATILE: state lost on restart)"}` };
  });

  await probe("dashboard", async () => {
    const { res, text } = await fetchText(`${base}/`, { headers }, cfg.timeoutMs);
    const ok = res.status === 200 && text.length > 0;
    return { name: "dashboard", status: ok ? "pass" : "fail", detail: ok ? `HTTP 200, ${text.length} bytes` : `HTTP ${res.status}` };
  });

  await probe("openapi", async () => {
    const { res, text } = await fetchText(`${base}/openapi.json`, { headers }, cfg.timeoutMs);
    const j = asRecord(json(text));
    const paths = asRecord(j?.paths);
    const ok = res.status === 200 && typeof paths?.["/v1/chat/completions"] === "object";
    return { name: "openapi", status: ok ? "pass" : "fail", detail: ok ? "/v1/chat/completions documented" : `HTTP ${res.status}, chat path present=${typeof paths?.["/v1/chat/completions"] === "object"}` };
  });

  const chatBody = (stream: boolean) => JSON.stringify({
    model: cfg.model,
    stream,
    messages: [{ role: "user", content: "Reply with exactly: live-ok" }],
  });

  if (cfg.chat) {
    await probe("chat", async () => {
      const { res, text } = await fetchText(`${base}/v1/chat/completions`, { method: "POST", headers, body: chatBody(false) }, cfg.timeoutMs);
      if (res.status !== 200) return { name: "chat", status: "fail", detail: `HTTP ${res.status}` };
      const c = classifyChat(json(text), res.headers.get("x-kono-degraded") !== null);
      return { name: "chat", status: c.ok ? "pass" : "fail", detail: `${c.reason}; content_chars=${c.contentChars}` };
    });
  }

  if (cfg.stream) {
    await probe("stream", async () => {
      const text = await fetchStreamText(`${base}/v1/chat/completions`, { method: "POST", headers, body: chatBody(true) }, cfg.timeoutMs);
      const c = classifySse(text);
      return { name: "stream", status: c.ok ? "pass" : "fail", detail: `${c.reason}; frames=${c.frames} content_chars=${c.contentChars}` };
    });
  }

  if (cfg.images) {
    await probe("images", async () => {
      const body = JSON.stringify({ model: "kono-image", prompt: "a simple red circle on white", n: 1, response_format: "url" });
      const { res, text } = await fetchText(`${base}/v1/images/generations`, { method: "POST", headers, body }, cfg.timeoutMs);
      const c = classifyImages(res.status, json(text));
      return { name: "images", status: c.status, detail: c.reason };
    });
  }

  const rpc = async (path: string, id: number, method: string, params?: unknown) => {
    const { res, text } = await fetchText(`${base}${path}`, {
      method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }),
    }, cfg.timeoutMs);
    return { res, body: asRecord(json(text)) };
  };

  if (cfg.protocols) {
    await probe("mcp-initialize", async () => {
      const { res, body } = await rpc("/mcp", 1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "kono-live-verify", version: "1.0.0" } });
      const result = asRecord(body?.result);
      const info = asRecord(result?.serverInfo);
      const ok = res.status === 200 && info?.name === "kono";
      return { name: "mcp-initialize", status: ok ? "pass" : "fail", detail: ok ? `server=${info?.name} protocol=${result?.protocolVersion}` : `HTTP ${res.status}` };
    });
    await probe("mcp-tools-list", async () => {
      const { res, body } = await rpc("/mcp", 2, "tools/list");
      const tools = Array.isArray(asRecord(body?.result)?.tools) ? (asRecord(body?.result)?.tools as unknown[]) : [];
      const ok = res.status === 200 && tools.length > 0;
      return { name: "mcp-tools-list", status: ok ? "pass" : "fail", detail: ok ? `${tools.length} tool(s)` : `HTTP ${res.status}, ${tools.length} tools` };
    });
    await probe("a2a-agent-card", async () => {
      const { res, text } = await fetchText(`${base}/.well-known/agent-card.json`, { headers }, cfg.timeoutMs);
      const j = asRecord(json(text));
      const skills = Array.isArray(j?.skills) ? j.skills : [];
      const ok = res.status === 200 && typeof j?.name === "string" && skills.length > 0;
      return { name: "a2a-agent-card", status: ok ? "pass" : "fail", detail: ok ? `name=${j?.name} skills=${skills.length}` : `HTTP ${res.status}` };
    });
  }

  if (cfg.mcpCall) {
    await probe("mcp-tools-call", async () => {
      if (!cfg.mcpTool) return { name: "mcp-tools-call", status: "fail", detail: "KONO_LIVE_MCP_TOOL is required" };
      const { res, body } = await rpc("/mcp", 3, "tools/call", { name: cfg.mcpTool, arguments: cfg.mcpArgs });
      const result = asRecord(body?.result);
      const ok = res.status === 200 && result?.isError !== true;
      return { name: "mcp-tools-call", status: ok ? "pass" : "fail", detail: ok ? "tool executed without isError" : `HTTP ${res.status} isError=${result?.isError === true}` };
    });
  }

  if (cfg.a2aTask) {
    await probe("a2a-task", async () => {
      const { res, body } = await rpc("/a2a", 4, "message/send", {
        message: { role: "user", parts: [{ type: "text", text: "Reply with exactly: live-ok" }] },
      });
      const result = asRecord(body?.result);
      const state = typeof asRecord(result?.status)?.state === "string" ? asRecord(result?.status)?.state : "unknown";
      const ok = res.status === 200 && state === "completed";
      return { name: "a2a-task", status: ok ? "pass" : "fail", detail: `HTTP ${res.status} state=${state}` };
    });
  }

  if (cfg.specificEndpoints) {
    await probe("specific-endpoints", async () => {
      if (!cfg.adminSecret) return { name: "specific-endpoints", status: "fail", detail: "KONO_LIVE_ADMIN_SECRET is required" };
      const { res, text } = await fetchText(`${base}/v1/admin/specific-endpoints`, { headers: { ...headers, "x-admin-secret": cfg.adminSecret } }, cfg.timeoutMs);
      // Count only; never print endpoint URLs or keys from the view.
      const j = json(text);
      const list = Array.isArray(j) ? j : Array.isArray(asRecord(j)?.endpoints) ? asRecord(j)?.endpoints as unknown[] : [];
      const ok = res.status === 200;
      return { name: "specific-endpoints", status: ok ? "pass" : "fail", detail: ok ? `admitted entr${list.length === 1 ? "y" : "ies"}=${list.length} (URLs/keys not shown)` : `HTTP ${res.status}` };
    });
  }

  const order = new Map(all.map((n, i) => [n, i]));
  results.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
  for (const r of results) {
    console.log(`${r.status.padEnd(4).toUpperCase()} ${r.name}${r.ms !== undefined ? ` (${r.ms}ms)` : ""} — ${sanitizeDetail(r.detail, secrets)}`);
  }
  const s = summarize(results);
  console.log(`\n${s.pass} pass, ${s.fail} fail, ${s.warn} warn, ${s.skip} skip — target ${base}`);
  console.log("Skipped/warn probes are NOT verified. See docs/live-verification.md.");
  return s.exitCode;
}

if (import.meta.main) {
  Deno.exit(await main().catch((err) => {
    console.error(`live-verify: ${sanitizeDetail(err instanceof Error ? err.message : String(err), [])}`);
    return 2;
  }));
}
