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

const ENGINES: Record<string, (q: string, n: number, ctx: ToolContext) => Promise<Hit[]>> = {
  duckduckgo: searchDDG,
  "duckduckgo-lite": searchDDGLite,
  mojeek: searchMojeek,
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

/** Fuse every engine that answered with reciprocal rank fusion. */
export async function search(query: string, opts: { limit?: number; engine?: string; diversify?: boolean; ctx: ToolContext }): Promise<{ hits: Array<Hit & { score: number; engines: string[] }>; engines: string[]; engines_failed: string[]; engines_empty: string[] }> {
  const limit = Math.min(Math.max(opts.limit ?? 8, 1), 20);
  const wanted = opts.engine && opts.engine !== "auto" ? [opts.engine] : ["duckduckgo", "wikipedia", "mojeek"];
  if (wanted.some((name) => !Object.hasOwn(ENGINES, name))) throw new Error("unknown search engine");
  const runs = await Promise.allSettled(wanted.map((name) => ENGINES[name](query, limit, opts.ctx)));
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
  return { hits, engines: answers.map((a) => a.engine),
    engines_failed: runs.flatMap((r, i) => r.status === "rejected" ? [wanted[i]] : []),
    engines_empty: runs.flatMap((r, i) => r.status === "fulfilled" && !r.value.length ? [wanted[i]] : []) };
}
