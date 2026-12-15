/**
 * arena.ai leaderboard prior (user directive 2026-12-14: "use the
 * arena.ai sort order").
 *
 * Source: Arena's official leaderboard dataset (lmarena-ai/
 * leaderboard-dataset, text_style_control / overall / latest — the
 * data behind https://arena.ai/leaderboard/text), read through the
 * Hugging Face datasets-server filter API. Cached in KV + memory,
 * refreshed at most daily, and NEVER on the chat path: ranking peeks
 * at the cache and kicks a background refresh when stale. Any fetch
 * failure degrades to the last good cache, then to live/static
 * ordering — chat is never blocked or failed by the leaderboard.
 */
import { kv } from "../state.ts";
import type { ArenaEntry } from "./provider-intel.ts";
import { memoryLevel } from "./memory-governor.ts";

export const ARENA_SOURCE =
  "arena.ai leaderboard (lmarena-ai/leaderboard-dataset, text_style_control/overall/latest via datasets-server.huggingface.co)";
const ARENA_URL = (offset: number) =>
  "https://datasets-server.huggingface.co/filter?dataset=lmarena-ai%2Fleaderboard-dataset" +
  `&config=text_style_control&split=latest&where=%22category%22%3D%27overall%27&orderby=%22rank%22&offset=${offset}&length=100`;
const KV_KEY = ["provider-intel", "arena-prior-v1"] as const;
const REFRESH_MS = 72 * 3600_000;
const RETRY_BACKOFF_MS = 6 * 3600_000;
const MAX_MODELS = 300;

export interface ArenaPrior {
  source: string;
  fetchedAt: number;
  publishDate: string | null;
  entries: ArenaEntry[];
  /** Last refresh error, when the cache is serving stale/no data. */
  error?: string;
}

let cache: ArenaPrior | null = null;
let refreshing: Promise<ArenaPrior | null> | null = null;
let lastAttemptAt = 0;

/** Model-name key for matching arena names to router model ids:
 *  lowercase alphanumerics only, org prefix and :free-style suffixes
 *  stripped ("openai/gpt-5:free" -> "gpt5", "GPT-5 (High)" -> "gpt5high"). */
export function normalizeModelKey(modelId: string): string {
  const leaf = modelId.split("/").filter(Boolean).pop() ?? modelId;
  return leaf.split(":")[0].toLowerCase().replace(/[^a-z0-9]/g, "");
}

const VARIANT_SUFFIXES = ["thinking", "high", "max", "xhigh", "preview", "latest", "instruct", "chat"];

function stripVariant(s: string): string {
  for (const suf of VARIANT_SUFFIXES) {
    if (s.endsWith(suf) && s.length > suf.length + 3) return s.slice(0, -suf.length);
  }
  return s;
}

// Indexed lookup: candidate ordering calls this once per catalog tuple
// (~4,600) per chat. The original linear scan re-normalized all ~500
// arena names per call — measured 833ms of CPU per ordering, enough to
// stall health checks on a 1.5-CPU host and flap the edge. Build the
// normalized-key index once per prior (exact + variant-stripped, best
// rank wins) and answer in O(1). Only {model, rank, rating} is ever
// retained — the raw dataset rows are dropped at parse time.
let indexCache: { prior: ArenaPrior; exact: Map<string, ArenaEntry>; variant: Map<string, ArenaEntry> } | null = null;

function arenaIndex(prior: ArenaPrior) {
  if (indexCache?.prior === prior) return indexCache;
  const exact = new Map<string, ArenaEntry>();
  const variant = new Map<string, ArenaEntry>();
  for (const e of prior.entries) {
    const ek = normalizeModelKey(e.model);
    if (!ek) continue;
    const prevExact = exact.get(ek);
    if (!prevExact || e.rank < prevExact.rank) exact.set(ek, e);
    const vk = stripVariant(ek);
    const prevVariant = variant.get(vk);
    if (!prevVariant || e.rank < prevVariant.rank) variant.set(vk, e);
  }
  indexCache = { prior, exact, variant };
  return indexCache;
}

export function arenaLookup(prior: ArenaPrior | null, modelId: string): ArenaEntry | undefined {
  if (!prior?.entries.length) return undefined;
  const key = normalizeModelKey(modelId);
  if (!key) return undefined;
  const idx = arenaIndex(prior);
  // Exact match wins; otherwise variant match: arena
  // "claude-opus-4-6-thinking" vs router "claude-opus-4.6" (and vice
  // versa) — strip known variant suffixes from both sides, best rank.
  return idx.exact.get(key) ?? idx.variant.get(stripVariant(key));
}

export function parseArenaRows(payload: unknown): { entries: ArenaEntry[]; publishDate: string | null } {
  const rows = (payload as { rows?: Array<{ row?: Record<string, unknown> }> })?.rows ?? [];
  const entries: ArenaEntry[] = [];
  let publishDate: string | null = null;
  for (const r of rows) {
    const row = r?.row ?? {};
    const model = typeof row.model_name === "string" ? row.model_name : "";
    const rank = Number(row.rank);
    const rating = Number(row.rating);
    if (!model || !Number.isFinite(rank) || !Number.isFinite(rating)) continue;
    entries.push({ model, rank, rating });
    if (!publishDate && typeof row.leaderboard_publish_date === "string") {
      publishDate = row.leaderboard_publish_date.slice(0, 10);
    }
  }
  return { entries, publishDate };
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Fetch + persist a fresh prior. Failure returns the previous cache
 *  (or null) with the error noted — never throws. */
export async function refreshArenaPrior(
  fetchFn: FetchFn = fetch,
  now = Date.now(),
): Promise<ArenaPrior | null> {
  lastAttemptAt = now;
  try {
    const entries: ArenaEntry[] = [];
    let publishDate: string | null = null;
    for (let offset = 0; offset < MAX_MODELS; offset += 100) {
      const res = await fetchFn(ARENA_URL(offset), { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`arena fetch HTTP ${res.status}`);
      const page = parseArenaRows(await res.json());
      entries.push(...page.entries);
      publishDate ??= page.publishDate;
      if (page.entries.length < 100) break;
    }
    if (!entries.length) throw new Error("arena fetch returned no rows");
    entries.sort((a, b) => a.rank - b.rank);
    cache = { source: ARENA_SOURCE, fetchedAt: now, publishDate, entries: entries.slice(0, MAX_MODELS) };
    await kv.set([...KV_KEY], cache).catch(() => {});
    return cache;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    if (cache) cache = { ...cache, error };
    else cache = { source: ARENA_SOURCE, fetchedAt: 0, publishDate: null, entries: [], error };
    return cache.entries.length ? cache : null;
  }
}

async function loadFromKv(): Promise<void> {
  if (cache?.entries.length) return;
  try {
    const entry = await kv.get<ArenaPrior>([...KV_KEY]);
    if (entry.value?.entries?.length) cache = entry.value;
  } catch { /* KV unavailable: live/static ordering */ }
}

/**
 * Non-blocking peek for the ranking path: returns whatever is cached
 * (possibly null/stale) immediately and refreshes in the background
 * when the cache is older than a day. Chat never waits on arena.
 */
export function arenaPriorPeek(now = Date.now()): ArenaPrior | null {
  const stale = !cache || now - cache.fetchedAt > REFRESH_MS;
  const attemptDue = now - lastAttemptAt > RETRY_BACKOFF_MS;
  if (stale && attemptDue && !refreshing) {
    lastAttemptAt = now;
    refreshing = loadFromKv()
      .then(() => {
        if (cache && now - cache.fetchedAt <= REFRESH_MS) return cache;
        if (memoryLevel() !== "ok") return cache;
        return refreshArenaPrior(fetch, now);
      })
      .catch(() => null)
      .finally(() => { refreshing = null; });
  }
  return cache?.entries.length ? cache : null;
}

/** Status view for admin/scoreboard: source + fetched-at always cited. */
export function arenaStatus(now = Date.now()): {
  source: string;
  fetched_at: string | null;
  publish_date: string | null;
  models: number;
  stale: boolean;
  error: string | null;
} {
  return {
    source: ARENA_SOURCE,
    fetched_at: cache?.fetchedAt ? new Date(cache.fetchedAt).toISOString() : null,
    publish_date: cache?.publishDate ?? null,
    models: cache?.entries.length ?? 0,
    stale: !cache || now - cache.fetchedAt > REFRESH_MS,
    error: cache?.error ?? null,
  };
}

/** Test seam. */
export function setArenaPriorForTest(prior: ArenaPrior | null): void {
  cache = prior;
  lastAttemptAt = prior?.fetchedAt ?? 0;
}
