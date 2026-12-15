# RAG — knowledge index (operator doc)

The router keeps a hybrid (BM25 + dense) knowledge index over its own
history and workspace, so chat, tool calls, code, docs, traces and evals
are retrievable instead of only visible in the moment. This doc is the
operator reference; the design decisions it implements are D1–D7 in
`RAG_CHANGE_MAP.md`.

## Collections (D2): one per kind

| Collection | Kind | Contents |
| --- | --- | --- |
| `rag-chat` | chat | One chunk per chat message, carrying its neighbours (D3) |
| `rag-tool` | tool | One chunk per tool call, ALWAYS with its result in the same unit |
| `rag-code` | code | One chunk per exported symbol: signature + docstring + file + line range |
| `rag-docs` | docs | README / CHANGES / CODE_INDEX / `docs/*` sections, plus catalog and skill aggregates |
| `rag-trace` | trace | Sampled, capped span summaries (see below) — never full io bodies |
| `rag-eval` | eval | Eval definitions + results (only when a durable eval store exists; today it does not — see limits) |

The legacy `default` collection (ad-hoc text/URL indexing from the
dashboard) is untouched. Ceiling: **5000 unique chunks per collection**,
checked before embedding, per collection.

## Scope model (D1)

Every chunk carries `scope: { namespace, ownerHash? }`. Namespace
equality is enforced at the RAG layer: a search only ever returns
chunks from the caller's namespace. The `default` namespace is
`"shared"`; the dashboard sends `x-kono-session` as the namespace.
Ingestion into `"shared"` is allowed but is single-tenant-shared by
definition — on a multi-user deployment, give each tenant its own
session namespace.

`ownerHash` is audit-only, never a key. Backfill defaults to the
caller's own owner hash (sha256 of the auth/session header), so one
operator's backfill never ingests another owner's checkpoint runs;
an explicit `owner_hash` in the backfill body scopes to a different
owner instead.

## Retrieval: hybrid, gated, re-ranked (D4)

`searchRagKinds` (toolbox/rag-retrieval.ts) fuses BM25 + dense with
reciprocal rank fusion (k=60), then re-ranks:

```
score = 0.8 * fused + 0.15 * recency (7-day half-life) + 0.05 * usage
```

The **gate runs on raw evidence before fusion**: a chunk passes only
if BM25 > 0 or dense cosine >= the per-embedder floor — **0.10 for
hash-384, 0.20 for MiniLM / remote embedders**. Below the floor the
query returns nothing, rather than the least-bad chunk.

The floor was re-measured live on 2026-12-12 (MiniLM
`Xenova/all-MiniLM-L6-v2`, 384-dim, first load 1729 ms, warm 6 ms):
a paraphrase pair scored **0.8293** while unrelated pairs scored
**0.0031 / -0.0034 / 0.0567** — the 0.20 floor sits well between noise
(≤ 0.057) and signal (0.83), so it stands unchanged.

**Known ranking quirk (measured, not fixed):** RRF is rank-only, so
when BM25 and dense disagree on the top hit they can tie exactly
(both fused 0.95) and the tie breaks on recency millisecond order —
a coin flip for rank 1. The acceptance tests assert top-3 for the
affected case and precision@1 ≥ 0.8 across the table; see
"what would make retrieval better" in the Packet 3 report. The score
shown in the dashboard is a relevance score, never a probability.

**Usage is dormant:** `usageCount` is read by the re-ranker but
nothing records it yet, so the usage term is always 0 today.

## Automatic indexing (hooks, D5)

Fire-and-forget, never throws, never delays a turn or a call:

- **Chat** — `checkpointTurn()` calls `ingestChatTurn` with the saved
  turn's messages (including `role:"tool"` results) once the save
  succeeds. Non-string content (OpenAI part arrays) is flattened
  first; image/audio parts are dropped.
- **Tool calls** — `executeToolCalls()` calls `ingestToolCall` after
  each execution, result text via `toolResultContent()` (64 KiB cap).
  Calls without a `runId` (non-chat paths) are skipped.
- **Traces** — the trace sink (`toolbox/rag-trace-sink.ts`) subscribes
  to span ends and writes **sampled (25%, deterministic FNV-1a hash)
  capped summaries** into `rag-trace`: tool name, a 200-char args
  sketch, a 200-char result sketch, duration, success — total ≤ 600
  chars, secrets scrubbed. Full 32 KB io bodies are deliberately out.
  Spans carry no tenant, so the sink writes to the `"shared"`
  namespace; chat-loop tool calls have no `"tool"` spans and are
  covered by the execute hook instead.
- **Flush** — hooks only enqueue. A 30 s auto-flush interval (started
  in `registerRagRoutes`, unref'd) drains the queue; `flushRagIngest()`
  drains it on demand.
- **Third-party material** (`toolbox/rag-external.ts`) — everything read
  from outside is indexed into `rag-docs` with provenance (title, URL,
  source, fetch time), chunked at ~1200 chars: `web_search` snippets and
  fetched pages, `web_fetch` readable content, `research_topic` hits
  (scholarly/entity/package/Q&A), and unauthenticated `http_request`
  GET responses. Authenticated API responses are never indexed. Opt out
  with `KONO_INDEX_EXTERNAL=0`.
- **System knowledge** — at boot the tool catalogue and the
  configuration surface (env names from `.env.example`, never values)
  are indexed into the `shared` namespace; content-addressed, so
  reboots dedupe before embedding.
- **Long bodies split** — chat messages and tool results over ~1600
  chars split into overlapping pieces (header repeated), so the whole
  body is inside the embedder's token window, not just its head.
- **File remainder** — JS/TS lines outside every symbol/facet (imports,
  top-level wiring, header comments) index as `top-level` chunks;
  `.env.example`, `.gitignore`, `.mdx`, `.ipynb` and similar text files
  classify as indexable (real `.env*` and lockfiles never do).

`rag_search` with no collection (or `"all"`) searches **everything**:
every kind in the caller's namespace, the `shared` namespace, and the
legacy `default` collection, merged by score. Naming a collection
searches only it.

A dead embedder or bad input never fails a turn, a call, or a
checkpoint save (proven by tests in `tests/rag_quality_test.ts`).

**Ingester storage (Packet 3 fix):** the ingester writes through the
same store as search — the durable KV when a KV handle is threaded in
(`RagIngesterOptions.caps`, `setRagIngestCaps()` at server startup),
the in-isolate MEM map otherwise. The MEM map is invisible to the
KV-backed search path, so an ingester without caps silently indexes
into a void. Backfill jobs pass the request's caps explicitly.

## Backfill + reindex

- `POST /v1/rag/backfill` (admin) — `{ sources, owner_hash?,
  max_chunks?, max_files? }` → `202 { job_id, status: "running" }`.
  Sources: `chat tool code docs trace eval catalog skills`. The job
  runs in the background, persists intra-source progress while a
  source runs and its record after each source, and is resumable:
  `POST /v1/rag/backfill { resume_job_id }` continues from the
  persisted cursor (404 unknown, 409 if already running, 200 if
  already done). Caps chosen at creation (`max_chunks`, `max_files`)
  persist on the job record and bind the background run and any
  resume. Sources stream/page their reads (checkpoint manifests are
  range-paged past chunk subtrees, never collect-all), every store
  read is per-read-timeout bounded, and the 30-minute job deadline is
  observed between pages, loads, embeds, and writes: a deadline ends
  the job `"failed"` with `bounded_stop: true`, partial source stats,
  and the cursor still on the unfinished source. Other failing
  sources record errors and the job continues. Backfill lands in the
  caller's namespace. A second run over the same corpus is a free
  no-op (content-addressed dupes). Collections listing includes the
  per-kind `rag-*` collections with counts derived from stored chunks.
- `GET /v1/rag/jobs/:id` (admin) — files scanned/indexed, chunks
  added, dupes skipped, errors, embed model, started/finished,
  per-source breakdown, checkpoint cursor, persisted caps, and
  `current_source`/`progress` while running.
- `POST /v1/rag/collections/:name/reindex` (admin) — re-embeds every
  chunk of one collection under the current model, in place (same id),
  returning before/after counts + `dimension_mismatch_fixed`. This is
  the repair path for silent lexical-only degradation: chunks whose
  dims do not match the current model score dense = -1 and can only
  pass the gate on lexical evidence. The dashboard shows a
  stale-model warning with a one-click reindex when a collection's
  model differs from the model the server currently uses.

**Build-then-swap:** for changed files, backfill builds fresh chunks
and flushes them first, and only deletes the stale chunks when the
fresh write fully succeeded. A failed flush leaves the stale chunks
in place instead of deleting the only copy.

## Dashboard panel

The RAG panel (Tools → Dashboard → Knowledge index) offers
collections, ad-hoc text/URL indexing, hybrid search with kind
badges and 2-decimal scores, a backfill source picker with a Run
button and polled progress + last-run summary, and the stale-model
warning. It never dumps raw JSON blobs or full hit text into the
transcript.

## Known limits

- **No durable eval store.** Evals are computed on the fly, so the
  eval backfill source always returns zero with a note. Eval
  definitions + results become backfillable only if a durable eval
  store is added.
- **Trace sink is `"shared"` and sampled.** No per-tenant traces;
  chat-loop tool calls are covered by the execute hook, not the sink.
- **Two ingesters flushing concurrently can overfill** a collection:
  the 5000 ceiling is check-then-write, not atomic — the same
  property as the existing `rag_index` path. Do not claim atomicity.
- **Reindex is synchronous and bounded by the request deadline**
  (30 min signal on the HTTP path). Very large collections should be
  reindexed in slices or via the job endpoint in future work.
- **Deliberately never indexed:** raw trace io bodies, eval subagent
  transcripts, forged-tool code bodies, clipboard content, raw args
  verbatim for sensitive tools (secrets are scrubbed at index time).
- **Chat "Retrieved context" disclosure** (showing which chunks a
  chat turn retrieved, inline in the transcript) belongs to the
  chat-transcript-timeline track and is not built here.
- **Hit usage is not recorded** (see above) — the re-ranker's usage
  term is dormant until something writes `usageCount`.
