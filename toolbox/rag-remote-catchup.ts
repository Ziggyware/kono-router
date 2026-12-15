// Remote-embedding catch-up (Dec 15: "embeddings should have a ton of
// requests but only 2 have even been sent").
//
// Diagnosis: discovery/auth were fine (lite health: mode remote,
// available). The corpus was indexed BEFORE the embedding service
// existed, with local/hash vectors, and ingest dedupes by chunk id
// BEFORE embedding — so existing content never generates a remote
// request. New content only arrives via live hooks, whose in-memory
// queue flushed every 30s while deploys restart the app ~every
// minute, losing queued work. Net: ~1 embed call.
//
// Fix: when a remote endpoint is discovered, re-embed every stored
// chunk whose embed_model differs from the remote model (hash-384 /
// local / pending), paced in small batches, memory-gated, resumable
// across restarts (rewritten chunks match the model and are skipped
// next boot). Also index existing workspace files incrementally.
// Triggered at boot (shared namespace) and on RAG use (caller's
// namespace). KONO_EMBED_CATCHUP=0 disables. This is the user-ordered
// "index all existing content" pass, distinct from the paused
// backfill jobs (which stay paused).

import { memoryLevel } from "../engine/memory-governor.ts";
import { discoverEmbedEndpoint, remoteEmbed } from "./embed-client.ts";
import { indexWorkspaceLive } from "./rag-live.ts";
import { MAX_CHUNKS } from "./rag.ts";
import { RAG_KIND_COLLECTIONS } from "./rag-schema.ts";
import { store } from "./store.ts";
import { quantize } from "./vec.ts";
import type { ToolCaps, ToolContext } from "./types.ts";

interface StoredChunk {
  id: string;
  text?: string;
  embed_model?: string;
  dims?: number;
  scope?: { namespace?: string };
  [key: string]: unknown;
}

export interface CatchupStats {
  namespace: string;
  model: string | null;
  scanned: number;
  stale: number;
  reembedded: number;
  failed: number;
  workspaceFiles: number;
  workspaceChunks: number;
  done: boolean;
  at: number;
}

const BATCH = 16;
const PACE_MS = 1_000;
const MAX_CATCHUP_CHUNKS_PER_RUN = 128;
const RETRY_MS = 10 * 60_000;
const running = new Map<string, Promise<CatchupStats>>();
const lastRun = new Map<string, CatchupStats>();
let lastStats: CatchupStats | null = null;

export function remoteCatchupStats(): CatchupStats | null {
  return lastStats;
}
export function __resetCatchupForTest(): void {
  running.clear();
  lastRun.clear();
  lastStats = null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runRemoteCatchup(
  caps: ToolCaps,
  opts: { embed?: typeof remoteEmbed; discover?: typeof discoverEmbedEndpoint; paceMs?: number } = {},
): Promise<CatchupStats> {
  const namespace = caps.namespace ?? "shared";
  const stats: CatchupStats = {
    namespace, model: null, scanned: 0, stale: 0, reembedded: 0,
    failed: 0, workspaceFiles: 0, workspaceChunks: 0, done: false, at: Date.now(),
  };
  const endpoint = await (opts.discover ?? discoverEmbedEndpoint)();
  if (!endpoint) return stats; // no remote: never masquerade local/hash as catch-up
  const embed = opts.embed ?? remoteEmbed;
  const s = store(caps);
  const collections = new Set<string>(Object.values(RAG_KIND_COLLECTIONS));
  try {
    const rows = await s.list<{ name?: string }>(["rag", "c"], { limit: 200 });
    for (const r of rows) if (r.value?.name) collections.add(r.value.name);
  } catch { /* kind collections still covered */ }

  for (const coll of collections) {
    let chunks: StoredChunk[] = [];
    try {
      const rows = await s.list<StoredChunk>(["rag", "d", coll], { limit: MAX_CHUNKS });
      chunks = rows.map((r) => r.value).filter((c) =>
        c && typeof c.id === "string" && typeof c.text === "string" && c.text.trim() &&
        (!c.scope?.namespace || c.scope.namespace === namespace)
      );
    } catch { continue; }
    stats.scanned += chunks.length;
    // Model known from discovery; chunks already on it are skipped.
    const target = endpoint.model;
    const stale = chunks.filter((c) => {
      if (!c.embed_model || c.embed_model === "hash-384" || c.embed_model === "local") return true;
      return Boolean(target && c.embed_model !== target);
    });
    stats.stale += stale.length;
    const capped = stale.slice(0, Math.max(0, MAX_CATCHUP_CHUNKS_PER_RUN - stats.reembedded));
    if (capped.length === 0) continue;
    for (let i = 0; i < capped.length; i += BATCH) {
      while (memoryLevel() === "critical") await sleep(5_000);
      const batch = capped.slice(i, i + BATCH);
      const res = await embed(batch.map((c) => c.text!)).catch(() => null);
      if (!res || res.vectors.length !== batch.length) {
        stats.failed += batch.length;
        break; // remote went away; retry next trigger/boot
      }
      stats.model = res.model;
      for (let j = 0; j < batch.length; j++) {
        try {
          await s.put(["rag", "d", coll, batch[j].id], {
            ...batch[j],
            vec: quantize(res.vectors[j]),
            embed_model: res.model,
            dims: res.vectors[j].length,
          });
          stats.reembedded++;
        } catch { stats.failed++; }
      }
      if (opts.paceMs !== 0) await sleep(opts.paceMs ?? PACE_MS);
    }
  }

  // Existing workspace files not yet live-indexed (opt-in to prevent boot-time bandwidth spikes).
  if (Deno.env.get("KONO_EMBED_WORKSPACE_CATCHUP") === "1") {
    try {
      const ctx: ToolContext = {
        signal: AbortSignal.timeout(10 * 60_000), now: Date.now(),
        deadlineMs: 600_000, locals: {}, caps,
      };
      const ws = await indexWorkspaceLive(ctx);
      stats.workspaceFiles = ws.filesIndexed;
      stats.workspaceChunks = ws.chunks;
    } catch { /* workspace catch-up is best-effort */ }
  }

  stats.done = stats.failed === 0;
  stats.at = Date.now();
  lastStats = stats;
  lastRun.set(namespace, stats);
  if (stats.reembedded || stats.workspaceChunks) {
    console.log(
      `embed catchup ${namespace}: reembedded=${stats.reembedded}/${stats.stale} ` +
      `workspace=${stats.workspaceFiles} files/${stats.workspaceChunks} chunks model=${stats.model}`,
    );
  }
  return stats;
}

/** Fire-and-forget trigger: deduped in-process, retried after 10 min
 *  when incomplete, skipped when a completed pass is fresh. */
export function ensureRemoteCatchup(caps: ToolCaps): void {
  if (Deno.env.get("KONO_EMBED_CATCHUP") !== "1") return;
  const namespace = caps.namespace ?? "shared";
  if (running.has(namespace)) return;
  const prev = lastRun.get(namespace);
  if (prev && Date.now() - prev.at < RETRY_MS && (prev.done || prev.model)) return;
  const p = (async () => {
    await sleep(3_000); // let boot/chat settle; pacing does the rest
    return runRemoteCatchup(caps);
  })().catch(() => ({
    namespace, model: null, scanned: 0, stale: 0, reembedded: 0, failed: 1,
    workspaceFiles: 0, workspaceChunks: 0, done: false, at: Date.now(),
  } satisfies CatchupStats)).finally(() => running.delete(namespace));
  running.set(namespace, p);
}
