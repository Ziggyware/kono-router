// Shared backfill job types (Packet 3). Split from toolbox/rag-backfill.ts
// to stay under the 24 KB cohesive ceiling; the job engine, the run
// (chat/tool) sources and the workspace (code/docs) sources all share
// these — this module has no runtime imports from them, so no cycle.
import type { CodeIndexData } from "../code-index/types.ts";
import type { ToolSkillRecord } from "../tool-plane/skills.ts";
import type { RunCheckpoint } from "../routes/chat/checkpoint.ts";
import type { EmbedFn, RagIngester } from "./rag-ingest.ts";
import type { RagChunk } from "./rag-schema.ts";
import type { ToolContext } from "./types.ts";

export type BackfillSource =
  | "chat"
  | "tool"
  | "code"
  | "docs"
  | "trace"
  | "eval"
  | "catalog"
  | "skills";

export const BACKFILL_SOURCES: BackfillSource[] = [
  "chat",
  "tool",
  "code",
  "docs",
  "trace",
  "eval",
  "catalog",
  "skills",
];

export interface BackfillSourceStats {
  scanned: number;
  indexed: number;
  chunks: number;
  dupes: number;
  errors: string[];
  note?: string;
}

export interface BackfillJobRecord {
  job_id: string;
  status: "running" | "done" | "failed";
  namespace: string;
  sources: BackfillSource[];
  ownerHash?: string;
  created_at: number;
  started_at: number;
  finished_at?: number;
  embed_model: string;
  files_scanned: number;
  files_indexed: number;
  chunks_added: number;
  dupes_skipped: number;
  errors: string[];
  per_source: Partial<Record<BackfillSource, BackfillSourceStats>>;
  checkpoint: { next_source: number };
  bounded_stop?: boolean;
}

export interface BackfillRun {
  runId: string;
  owner: string;
  load: () => Promise<RunCheckpoint | null>;
}

export interface BackfillOptions {
  namespace: string;
  sources?: BackfillSource[];
  ownerHash?: string;
  /** New-chunk budget for this run (default 1000). */
  maxChunks?: number;
  /** Files scanned per VFS source (default 200). */
  maxFiles?: number;
  /** Max checkpoint runs scanned (default 500). */
  maxRuns?: number;
  embed?: EmbedFn;
  /** Repo root for the CODE_INDEX path (default: none — VFS only). */
  repoRoot?: string;
  /** CODE_INDEX data, when the caller already loaded it (test seam). */
  codeIndexData?: CodeIndexData;
  /** Test seams: override the durable-source listings. */
  listRuns?: () => Promise<BackfillRun[]> | AsyncIterable<BackfillRun>;
  catalogRows?: () => Promise<Array<{ provider: string; models: string[] }>>;
  skillRecords?: () => Promise<ToolSkillRecord[]>;
}

export const DEFAULT_MAX_CHUNKS = 1000;
export const DEFAULT_MAX_FILES = 200;
export const DEFAULT_MAX_RUNS = 500;
export const EMPTY_STATS = (): BackfillSourceStats => ({
  scanned: 0,
  indexed: 0,
  chunks: 0,
  dupes: 0,
  errors: [],
});

export interface Runner {
  ctx: ToolContext;
  record: BackfillJobRecord;
  opts: BackfillOptions;
  ingester: RagIngester;
  maxChunks: number;
  boundedStop: boolean;
  model(): string;
  remaining(): number;
  emit(drafts: RagChunk[]): Promise<{ indexed: number; dupes: number; failed: number }>;
}

