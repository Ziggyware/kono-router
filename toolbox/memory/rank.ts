/** Vector memory store & tools — see toolbox/memory/*.ts. */

import { store } from "../store.ts";
import type { ToolContext } from "../types.ts";
import { isObj, tokenize } from "../util.ts";
import { bm25, cosineI8, dequantize, embed, quantize, rankOf, rrf } from "../vec.ts";

interface Link { to: string; rel: string; at: number }
export interface Memory {
  id: string;
  text: string;
  kind: string;
  tags: string[];
  importance: number;
  created: number;
  updated: number;
  accessed: number;
  uses: number;
  expires?: number;
  vec: string;
  hash: string;
  links: Link[];
  source?: string;
}

export const MAX_MEMORIES = 5000;
const HALF_LIFE_DAYS = 14;

export const memStore = (ctx: ToolContext) => store(ctx.caps);
export const keyOf = (id: string): string[] => ["mem", "i", id];

export async function allMemories(ctx: ToolContext): Promise<Memory[]> {
  const rows = await memStore(ctx).list<Memory>(["mem", "i"], { limit: MAX_MEMORIES });
  const now = Date.now();
  return rows.map((r) => r.value).filter((m) => m && typeof m.text === "string" && (!m.expires || m.expires > now));
}

export const recency = (m: Memory, now: number): number => Math.exp(-(now - m.updated) / (HALF_LIFE_DAYS * 86_400_000));

// Consolidation needs to merge true duplicates without merging two different
// facts that happen to share boilerplate ("the user prefers …"). Cosine alone
// is not enough for a lexically-projected vector, so the decision is a
// conjunction: very high cosine, or high cosine *and* near-total containment of
// the shorter memory's content words.
const STOP = new Set("a an and are as at be but by for from has have he her his i if in is it its of on or that the their them then there these they this to was were will with you your we our not no do does did can could should would about into over under than so such very just".split(" "));
function contentTokens(text: string): Set<string> {
  return new Set(tokenize(text).filter((w) => w.length > 1 && !STOP.has(w)));
}
export function containment(a: string, b: string): number {
  const A = contentTokens(a), B = contentTokens(b);
  if (A.size === 0 || B.size === 0) return 0;
  let shared = 0;
  for (const t of A) if (B.has(t)) shared++;
  return shared / Math.min(A.size, B.size);
}

export function tagsOf(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).toLowerCase().trim()).filter(Boolean).slice(0, 20);
  if (typeof v === "string") return v.split(/[,\s]+/).map((s) => s.toLowerCase().trim()).filter(Boolean).slice(0, 20);
  return [];
}

export function parseLinks(v: unknown): Link[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 20).flatMap((raw) => {
    if (typeof raw === "string") return [{ to: raw.trim(), rel: "related", at: Date.now() }];
    if (!isObj(raw)) return [];
    const to = String(raw.to ?? raw.id ?? "").trim();
    return to ? [{ to, rel: String(raw.rel ?? raw.relation ?? "related").slice(0, 40), at: Date.now() }] : [];
  });
}

/** Hybrid memory ranking. Returns indices into `memories`. */
export function rank(memories: Memory[], query: string, opts: { tags?: string[]; kind?: string; minScore?: number }): Array<{ i: number; score: number; cosine: number }> {
  const now = Date.now();
  const filtered = memories
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => (!opts.kind || m.kind === opts.kind) && (!opts.tags?.length || opts.tags.some((t) => m.tags.includes(t))));
  if (filtered.length === 0) return [];
  const docs = filtered.map(({ m }) => ({ text: m.text }));
  const lexical = bm25(query, docs);
  const qv = quantize(embed(query));
  const qvec = dequantize(qv);
  const dense = filtered.map(({ m }) => cosineI8(qvec, dequantize(m.vec)));
  const fused = rrf([rankOf(lexical), rankOf(dense)]);
  const maxUse = Math.log1p(50);
  return filtered.map(({ m }, k) => {
    const sem = Math.max(0, dense[k]);
    // A query with no positive signal still returns the most important recent
    // memories instead of nothing: recall is a prior, not a filter.
    const hybrid = Math.max((fused[k] ?? 0) * 0.75, sem * 0.25);
    const score = hybrid * 0.6 + recency(m, now) * 0.15 + m.importance * 0.15 + Math.min(1, Math.log1p(m.uses) / maxUse) * 0.1;
    return { i: filtered[k].i, score, cosine: sem };
  }).filter((x) => x.score >= (opts.minScore ?? 0)).sort((a, b) => b.score - a.score);
}
