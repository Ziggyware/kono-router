# RAG EVERYTHING — Change Map (coordinator-merged, from 4 scouts)

Worktree: `~/workspace/nokey-refactor-rag`, branch `rag-everything`, base `origin/main` da480f5.
Status at map time: clean tree, zero commits on top of main. Baseline suite: to be measured by Packet 1
builder before any code change (last known main baseline ~594/7/22, but main has moved since — measure, don't assume).

## Load-bearing facts (all scout-verified, file:line in scout reports)

1. **Four retrieval systems already exist; unify, don't duplicate.** Durable KV RAG
   (`toolbox/rag.ts`), ephemeral per-request workspace RAG (`toolbox/context-rag.ts`),
   disk code index (`code-index/*` + `CODE_INDEX.md`, separate 512-dim embedder),
   vector memory (`toolbox/memory/*` with the repo's only metadata-aware ranker).
2. **`engine/deadline.ts` and `engine/sampling.ts` DO NOT EXIST on this base.**
   They live only on `unify-execution`. On da480f5 use `engine/dispatch/timeouts.ts` +
   `operationalNumber()` and `routes/chat/sampling.ts`. Never import unify modules.
3. **Three session identities guard the same data** — raw `toolNamespace` (RAG world,
   default `"shared"`), sha256 `ownerKey` (conversations/checkpoints), unscoped
   `runId`+claim (checkpoints). Top correctness risk. Chunk scope is decided in §Design.
4. **Traces and evals have NO durable store** — in-memory 256-entry ring, evals computed
   on the fly. Indexing them needs a NEW sink (`trace.ts:158 subscribe()`), not a hook.
5. **5000 unique chunks per collection, pre-write/pre-replace enforced** (`toolbox/rag.ts:47`,
   `tests/rag_capacity_test.ts`). Multi-signal volume hits it ~5x faster — sharding decided below.
6. **Three embedding dims in play** — hash/MiniLM 384, code-index 512, remote 1536.
   MiniLM and hash-384 are both 384-dim, so the length check passes while cosines are
   meaningless across models. Per-chunk `embed_model`+`dims` is mandatory.
7. **The no-gate test must be rewritten, not deleted** — `tests/rag_api_test.ts`
   "zero lexical+dense overlap still returns best-effort hits" + `mmrOrder` all-zero
   assertion. Packet 2 owns the rewrite.
8. **Chat never consults durable collections today** — `routes/chat/setup.ts:141-180`
   calls ephemeral `toolbox/context-rag.ts` only, and never passes `toolCalls`.
   `toolbox/context-rag.ts` rebuilds its whole index PER QUERY (≤160 files / 1.5 MB /
   1200 chunks) and uses hash-384 only, not the `embedTexts` chain.
9. **ca76358**: RAG inject 6→12 hits, 3200→16000 chars — but per-hit truncation is 900,
   so the 2000-char slice is currently a no-op. **4d92d47**: `hybridRelevance` fallback
   (all-zero → continuous blend rescaled max=1), `mmrOrder` all-pool, raw cosine,
   -1 = dimension mismatch.
10. **No backfill/reindex endpoint exists** (grep: zero hits). OpenAPI lockstep test
    (`tests/pages_test.ts`) requires every new route in `openapi.json`.
11. **Size ceilings**: 24 KB cohesive ceiling (test-enforced), 80 KB hard cap.
    Do NOT grow `toolbox/rag.ts` (16,364 B), `routes/chat/checkpoint.ts` (18,503 B),
    `code-index/ast.ts` (26,200 B, already over), `code-index/features.ts` (25,226 B, over).
    New RAG code goes in NEW files. New tests go in NEW `tests/rag_*` files — never
    append to `tests/tool_plane_test.ts` (79,972 B) or `tests/tools_test.ts` (79,936 B).
12. **Parallel-track collisions**: timeline (HIGH — same `routes/chat/*`, `routes/rag.ts`),
    unify rebase (HIGH — base dependency, will need a rebase pass after), security
    (MEDIUM — caps/namespace path, forged-tool boundaries), cleanup (LOW — `tool-plane/execute.ts`),
    fast-fail (none yet). This build is on da480f5 and will need rebase work later; do not
    try to pre-rebase.

## Design decisions (coordinator — builders follow these, do not relitigate)

- **D1 Scope**: every chunk carries `scope: { namespace, ownerHash? }`. Search and index
  enforce `namespace` equality at the RAG layer itself (never rely on the security
  track's store-layer work). Default `"shared"` namespace: ingestion into it is allowed
  but the operator doc must state it is single-tenant-shared. Backfill lands in the
  caller's namespace. `ownerHash` recorded where known (chat/checkpoint world) for audit
  and future join; never used as a key by itself.
- **D2 Sharding**: one collection per source kind under the namespace:
  `rag-chat`, `rag-tool`, `rag-code`, `rag-docs`, `rag-trace`, `rag-eval`.
  The 5000-chunk ceiling stays per collection, enforced pre-write exactly as today.
  Cross-kind search (Packet 2) queries the kind collections and fuses. The user-facing
  `default` collection is untouched (docs pasted via dashboard keep working).
- **D3 Chunk units**: a message chunk includes its neighbors (prev/next message id);
  a tool-call chunk ALWAYS includes its result in the same unit (never disconnected);
  a code chunk includes signature + docstring + file path + line range; a doc chunk
  includes its source path + section. Every chunk carries `links` (conversation/run,
  message, tool call, file/symbol) so results return context, not orphans.
- **D4 Ranking**: hybrid = lexical BM25 + dense cosine fused by reciprocal rank fusion
  (k=60), then re-ranked by score + recency + usage. Real relevance threshold, per
  embedder calibrated (hash-384 cosines are near-zero by nature — the gate must not
  starve hash-embedder queries; see contract scout risk #1). Score shown on every hit.
  Dedup across modes by content id, keeping the better score.
- **D5 Ingestion is fire-and-forget**: ingestion hooks enqueue; a background batcher
  embeds and writes. Indexing failures NEVER fail a chat turn, a tool call, or a
  checkpoint save. Ingestion never indexes RAG output itself (loop guard: skip any
  content whose source is a RAG result).
- **D6 Secrets**: never index raw tool arguments verbatim for sensitive tools; scrub
  obvious secrets (keys/tokens/passwords patterns) at index time; index by allow-list
  of sources (D7), never by "everything we can reach" without a decision.
- **D7 Sources in scope**: chat messages, tool calls+responses, source code, docs
  (README/CHANGES/CODE_INDEX/docs/*), traces/spans (sampled/capped summaries, not full
  32 KB io bodies), eval definitions + results, catalog entries (global, once),
  learned tool skills (global aggregates). Deliberately OUT for now: raw trace io
  bodies, eval subagent transcripts, forged-tool code bodies, clipboard content.
  Packet 3's report must restate this list with reasons.

## Packet sequence (SEQUENTIAL — each green before the next starts)

### Packet 1 — Multi-signal index schema + chat/tool ingestion (functions + tests, NO pipeline wiring)
- NEW: `toolbox/rag-schema.ts` (Chunk kinds, meta, scope, links, per-chunk embed_model/dims),
  `toolbox/rag-ingest.ts` (chat chunker, tool-call+result chunker, fire-and-forget queue/batcher,
  loop guard, secret scrub, ceiling-aware writer), `tests/rag_schema_test.ts`,
  `tests/rag_ingest_test.ts`.
- MODIFY (schema-level only): `toolbox/rag.ts` — extend Chunk type with meta/scope/links,
  scoped listing helper, per-kind collection helpers. Stay under 24 KB.
- MUST NOT touch: retrieval/ranking/fusion, `routes/rag.ts` search behavior, chat pipeline
  hooks, backfill endpoints, UI.
- Acceptance first: scope-enforcement tests (cross-namespace read refused), chunk-unit
  tests (tool call+result together, message+neighbors), never-throws tests, ceiling tests.

### Packet 2 — Source-code + docs ingestion, hybrid fusion retrieval, real ranking
- NEW: `toolbox/rag-code.ts` (code+docs ingestion from CODE_INDEX data + live file reads,
  incremental by workspaceSig), `toolbox/rag-fusion.ts` (RRF fusion, ranking, threshold,
  dedup, recency+usage), `toolbox/rag-retrieval.ts` (multi-mode orchestrator across kind
  collections, metadata filters, linked-result expansion), `tests/rag_fusion_test.ts`,
  `tests/rag_code_test.ts`.
- MODIFY: `routes/rag.ts` search params only (metadata filters: kind/conversation/tool/file/
  time-range/success; mode selection) + `openapi.json` lockstep; `tests/rag_api_test.ts`
  — REWRITE the no-gate assertions (zero-overlap + all-zero mmrOrder) to the gated
  behavior; do not delete silently.
- MUST NOT touch: ingestion functions (P1), pipeline hooks/backfill (P3), UI.
- Depends on P1 HEAD. Reuse `toolbox/vec.ts` primitives; do not duplicate them.

### Packet 3 — Automatic indexing hooks, backfill/reindex, retrieval-quality tests, live verification
- NEW: `routes/rag-backfill.ts` (or extend `routes/rag.ts`) — `POST /v1/rag/backfill`
  (admin, async job + `GET /v1/rag/jobs/:id`, checkpointed/resumable/bounded per run),
  `POST /v1/rag/collections/:name/reindex` (re-embed under current model),
  `tests/rag_quality_test.ts` (precision@k named cases — written BEFORE the retrieval
  code they test is considered done; cases: find the tool call that failed with X,
  find the conversation where Y was decided, find the function that does Z),
  `tests/rag_backfill_test.ts`.
- MODIFY: `routes/chat/checkpoint-resume.ts:99 checkpointTurn()` (ingestion hook — async,
  never throws, never delays save), `tool-plane/execute.ts` (tool ingestion hook at
  `executeToolCalls`/`toolResultContent` level, fire-and-forget), `trace.ts` subscribe
  sink for trace summaries, `ui/rag-panel.js` + `index.html` (backfill controls, kind
  badges, scores, links — minimal surface per surface scout §3), `openapi.json`,
  `README.md` (operator backfill procedure), `docs/rag.md` (new operator doc).
- Live verification in the worktree: full loop (index → search → backfill → quality tests).
- Depends on P2 HEAD.

## Verification (every packet)
- Baseline full suite measured FIRST in the worktree before code changes.
- Acceptance tests before implementation. Typecheck + full suite after every edit.
- Final suite per packet: ZERO new failures vs that packet's baseline.
- Reviewer pass that can block shipping (builder self-review + coordinator verification).
- Regenerate CODE_INDEX.md (`deno task index`) at the end if any source file changed.
- Report per packet: files changed, test counts (incl. precision@k numbers for P3),
  HEAD, omissions, and what would make retrieval better next.
