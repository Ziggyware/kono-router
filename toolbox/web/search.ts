import { operationalNumber } from "../../engine/operational-settings.ts";
import type { Json, ToolContext } from "../types.ts";
import { decodeEntities, oneLine, stripTags } from "../util.ts";
import { httpFetch } from "./fetch.ts";
import { attr } from "./extract.ts";

// --- keyless search ---------------------------------------------------------

export interface Hit {
  title: string;
  url: string;
  snippet: string;
  engine: string;
  rank: number;
}

const cleanUrl = (raw: string): string => {
  let href = decodeEntities(raw).trim();
  if (href.startsWith("//")) href = "https:" + href;
  try {
    const url = new URL(href);
    // DuckDuckGo wraps results: //duckduckgo.com/l/?uddg=<target>
    const target = url.searchParams.get("uddg") ?? url.searchParams.get("u") ?? url.searchParams.get("url");
    if (target && /^https?:/.test(target)) return target;
    // Bing wraps results: /ck/a?...&u=a1<base64url target>
    if (target?.startsWith("a1")) {
      try {
        const decoded = atob(target.slice(2).replace(/-/g, "+").replace(/_/g, "/"));
        if (/^https?:/.test(decoded)) return decoded;
      } catch { /* keep wrapped URL */ }
    }
    for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid"]) url.searchParams.delete(key);
    return url.toString();
  } catch {
    return href;
  }
};

function anchorsWithClass(html: string, cls: string): Array<{ href: string; text: string; end: number }> {
  const out: Array<{ href: string; text: string; end: number }> = [];
  const re = new RegExp(`<a\\b([^>]*class=["'][^"']*${cls}[^"']*["'][^>]*)>([\\s\\S]*?)<\\/a>`, "gi");
  for (const m of html.matchAll(re)) {
    const href = attr(`<a ${m[1]}>`, "href");
    if (!href) continue;
    out.push({ href, text: stripTags(m[2]), end: (m.index ?? 0) + m[0].length });
  }
  return out;
}

function snippetAfter(html: string, from: number, to: number): string {
  const slice = html.slice(from, to);
  const m = slice.match(/class=["'][^"']*(?:result__snippet|result-snippet|snippet|s)["'][^>]*>([\s\S]*?)<\/(?:a|div|td|p)>/i);
  return m ? oneLine(stripTags(m[1]), 400) : "";
}

async function searchDDG(query: string, limit: number, ctx: ToolContext): Promise<Hit[]> {
  const body = new URLSearchParams({ q: query, kl: "us-en" }).toString();
  const res = await httpFetch("https://html.duckduckgo.com/html/", {
    method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" }, timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS"), cacheMs: 0,
  }, ctx);
  if (res.status >= 400) throw new Error(`duckduckgo ${res.status}`);
  const html = new TextDecoder().decode(res.body);
  const anchors = anchorsWithClass(html, "result__a");
  return anchors.slice(0, limit).map((a, i) => ({
    title: oneLine(a.text, 200),
    url: cleanUrl(a.href),
    snippet: snippetAfter(html, a.end, anchors[i + 1]?.end ?? Math.min(html.length, a.end + 2000)),
    engine: "duckduckgo",
    rank: i,
  })).filter((h) => h.title && /^https?:/.test(h.url));
}

async function searchDDGLite(query: string, limit: number, ctx: ToolContext): Promise<Hit[]> {
  const res = await httpFetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, { timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS"), cacheMs: 0 }, ctx);
  if (res.status >= 400) throw new Error(`ddg-lite ${res.status}`);
  const html = new TextDecoder().decode(res.body);
  const anchors = anchorsWithClass(html, "result-link");
  return anchors.slice(0, limit).map((a, i) => ({
    title: oneLine(a.text, 200),
    url: cleanUrl(a.href),
    snippet: snippetAfter(html, a.end, anchors[i + 1]?.end ?? Math.min(html.length, a.end + 2000)),
    engine: "duckduckgo-lite",
    rank: i,
  })).filter((h) => h.title && /^https?:/.test(h.url));
}

async function searchMojeek(query: string, limit: number, ctx: ToolContext): Promise<Hit[]> {
  const res = await httpFetch(`https://www.mojeek.com/search?q=${encodeURIComponent(query)}`, { timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS"), cacheMs: 0 }, ctx);
  if (res.status >= 400) throw new Error(`mojeek ${res.status}`);
  const html = new TextDecoder().decode(res.body);
  const anchors = anchorsWithClass(html, "ob");
  return anchors.slice(0, limit).map((a, i) => ({
    title: oneLine(a.text, 200),
    url: cleanUrl(a.href),
    snippet: snippetAfter(html, a.end, anchors[i + 1]?.end ?? Math.min(html.length, a.end + 1500)),
    engine: "mojeek",
    rank: i,
  })).filter((h) => h.title && /^https?:/.test(h.url));
}

async function searchWikipedia(query: string, limit: number, ctx: ToolContext): Promise<Hit[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=${Math.min(limit, 20)}&srsearch=${encodeURIComponent(query)}`;
  const res = await httpFetch(url, { timeoutMs: operationalNumber("KONO_WEB_SEARCH_FALLBACK_MS") }, ctx);
  if (res.status >= 400) throw new Error(`wikipedia ${res.status}`);
  const data = JSON.parse(new TextDecoder().decode(res.body)) as Json;
  const rows = ((data.query as Json | undefined)?.search as Json[] | undefined) ?? [];
  return rows.map((row, i) => ({
    title: String(row.title ?? ""),
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(row.title ?? "")).replace(/%20/g, "_")}`,
    snippet: oneLine(stripTags(String(row.snippet ?? "")), 400),
    engine: "wikipedia",
    rank: i,
  })).filter((h) => h.title);
}


async function searchBing(query: string, limit: number, ctx: ToolContext): Promise<Hit[]> {
  const res = await httpFetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${Math.min(limit, 20)}`, { timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS"), cacheMs: 0 }, ctx);
  if (res.status >= 400) throw new Error(`bing ${res.status}`);
  const html = new TextDecoder().decode(res.body);
  const out: Hit[] = [];
  for (const m of html.matchAll(/<li class="b_algo"[\s\S]*?<h2[^>]*><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<p[^>]*>([\s\S]*?)<\/p>)?/gi)) {
    out.push({ title: oneLine(stripTags(m[2]), 200), url: cleanUrl(m[1]), snippet: m[3] ? oneLine(stripTags(m[3]), 400) : "", engine: "bing", rank: out.length });
    if (out.length >= limit) break;
  }
  return out.filter((h) => h.title && /^https?:/.test(h.url));
}

// --- rate-limit governor -----------------------------------------------------
// Novel load shape instead of blasting every engine on every query:
//  * hedged fan-out: one rotated primary + Wikipedia first; more engines
//    launch only if the yield is thin, so most queries cost 2 requests
//  * per-engine pacing: requests to one engine are serialized with a
//    minimum gap, so parallel tool calls cannot burst a single host
//  * circuit breaker: 429/403/503 cools that engine down (escalating),
//    and the hedge simply routes around it
//  * in-flight coalescing: identical concurrent searches share one run
const ENGINE_MIN_GAP_MS = 350;
const engineState = new Map<string, { chain: Promise<unknown>; lastAt: number; cooldownUntil: number; strikes: number }>();
const inflight = new Map<string, Promise<unknown>>();

function stateFor(name: string) {
  let s = engineState.get(name);
  if (!s) { s = { chain: Promise.resolve(), lastAt: 0, cooldownUntil: 0, strikes: 0 }; engineState.set(name, s); }
  return s;
}

export function engineCooldowns(): Record<string, number> {
  const now = Date.now(); const out: Record<string, number> = {};
  for (const [name, s] of engineState) if (s.cooldownUntil > now) out[name] = s.cooldownUntil - now;
  return out;
}

function runEngine(name: string, query: string, limit: number, ctx: ToolContext): Promise<Hit[]> {
  const s = stateFor(name);
  if (s.cooldownUntil > Date.now()) return Promise.reject(new Error(`${name} cooling down`));
  const run = s.chain.then(async () => {
    const wait = s.lastAt + ENGINE_MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    s.lastAt = Date.now();
    try {
      const hits = await ENGINES[name](query, limit, ctx);
      s.strikes = 0;
      return hits;
    } catch (e) {
      if (/\b(429|403|503)\b/.test(String(e))) {
        s.strikes++;
        s.cooldownUntil = Date.now() + Math.min(30_000 * 2 ** (s.strikes - 1), 600_000);
      }
      throw e;
    }
  });
  s.chain = run.catch(() => {});
  return run;
}

const ENGINES: Record<string, (q: string, n: number, ctx: ToolContext) => Promise<Hit[]>> = {
  duckduckgo: searchDDG,
  "duckduckgo-lite": searchDDGLite,
  mojeek: searchMojeek,
  bing: searchBing,
  wikipedia: searchWikipedia,
};

/** Prefer distinct hostnames while retaining the fused ranking within each host.
 * Host diversity is a coverage heuristic, not a guarantee of independent sources. */
export function diversifyHits<T extends { url: string }>(hits: T[], limit: number): T[] {
  const queues = new Map<string, T[]>();
  for (const hit of hits) {
    let host: string;
    try { host = new URL(hit.url).hostname.toLowerCase().replace(/^www\./, ""); }
    catch { host = hit.url; }
    const queue = queues.get(host) ?? [];
    queue.push(hit); queues.set(host, queue);
  }
  const out: T[] = [];
  while (out.length < limit && queues.size) {
    for (const [host, queue] of queues) {
      const hit = queue.shift();
      if (hit) out.push(hit);
      if (!queue.length) queues.delete(host);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** Fuse engines with reciprocal rank fusion. Auto mode hedges: a
 *  query-hash-rotated primary plus Wikipedia first, extra engines only
 *  when yield is thin — fewer requests, spread load, no burst. */
export function search(query: string, opts: { limit?: number; engine?: string; diversify?: boolean; ctx: ToolContext }): Promise<{ hits: Array<Hit & { score: number; engines: string[] }>; engines: string[]; engines_failed: string[]; engines_empty: string[]; engines_skipped: string[] }> {
  const key = `${query}\n${opts.limit ?? 8}\n${opts.engine ?? "auto"}\n${opts.diversify === true}`;
  const existing = inflight.get(key);
  if (existing) return existing as ReturnType<typeof search>;
  const run = searchOnce(query, opts).finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}

async function searchOnce(query: string, opts: { limit?: number; engine?: string; diversify?: boolean; ctx: ToolContext }) {
  const limit = Math.min(Math.max(opts.limit ?? 8, 1), 20);
  const explicit = opts.engine && opts.engine !== "auto" ? [opts.engine] : null;
  if (explicit?.some((name) => !Object.hasOwn(ENGINES, name))) throw new Error("unknown search engine");
  // Rotate the primary by query hash so no single engine takes every hit.
  const primaries = ["duckduckgo", "mojeek", "bing"];
  let hash = 0; for (const c of query) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  const rotated = primaries.map((_, i) => primaries[(hash + i) % primaries.length]);
  const order = explicit ?? [...rotated, "duckduckgo-lite"];
  const wanted: string[] = [];
  const runs: Array<PromiseSettledResult<Hit[]>> = [];
  const launch = async (names: string[]) => {
    const batch = names.filter((n) => !wanted.includes(n));
    wanted.push(...batch);
    runs.push(...await Promise.allSettled(batch.map((name) => runEngine(name, query, limit, opts.ctx))));
  };
  // Wikipedia alone never satisfies yield: encyclopedia hits are a
  // supplement, not a web result set.
  const yieldSoFar = () => new Set(runs.flatMap((r, i) => r.status === "fulfilled" && wanted[i] !== "wikipedia" ? r.value.map((h) => h.url) : [])).size;
  if (explicit) await launch(explicit);
  else {
    await launch([rotated[0], "wikipedia"]);
    // Hedge only on thin yield: each extra engine is another request
    // against a free service, spent only when it can change the answer.
    for (const name of order.slice(1)) {
      if (yieldSoFar() >= Math.min(limit, 5)) break;
      await launch([name]);
    }
  }
  const answers = runs.flatMap((r, i) => (r.status === "fulfilled" && r.value.length ? [{ engine: wanted[i], hits: r.value }] : []));
  const merged = new Map<string, { hit: Hit; score: number; engines: string[] }>();
  for (const { engine, hits } of answers) {
    hits.forEach((hit, rank) => {
      const key = hit.url.replace(/\/$/, "");
      const existing = merged.get(key);
      const contribution = 1 / (60 + rank + 1);
      if (existing) {
        existing.score += contribution;
        if (!existing.engines.includes(engine)) existing.engines.push(engine);
        if (!existing.hit.snippet && hit.snippet) existing.hit.snippet = hit.snippet;
      } else merged.set(key, { hit: { ...hit }, score: contribution, engines: [engine] });
    });
  }
  const max = Math.max(...[...merged.values()].map((m) => m.score), 1e-9);
  const ranked = [...merged.values()]
    .map((m) => ({ ...m.hit, score: Number((m.score / max).toFixed(4)), engines: m.engines }))
    .sort((a, b) => b.score - a.score);
  const hits = opts.diversify ? diversifyHits(ranked, limit) : ranked.slice(0, limit);
  const all = explicit ?? [...order, "wikipedia"];
  return { hits, engines: answers.map((a) => a.engine),
    engines_failed: runs.flatMap((r, i) => r.status === "rejected" ? [wanted[i]] : []),
    engines_empty: runs.flatMap((r, i) => r.status === "fulfilled" && !r.value.length ? [wanted[i]] : []),
    engines_skipped: all.filter((n) => !wanted.includes(n)) };
}
