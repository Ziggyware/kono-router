// Embeddings admin inspection: duplicate index entries (exact copies
// still stored in several indexes, plus already-deduped shared rows
// and the references pointing at them), the raw record header of any
// stored row with appropriateness checks on every header value, and
// key slices of the vector (per-slice energy, top dimensions,
// histogram, downsampled series) for image visualization on the page.
//
// Read-only. Payloads are bounded: text previews, header fields with
// sizes, slice aggregates — never whole collections or raw vectors.
// Secret-looking meta/links values are redacted before they leave.

// Local mirrors of rag.ts MAX_CHUNKS/validName: importing rag.ts here
// closes an import cycle (rag -> rag-ingest -> rag) that TDZ-fails
// when this module is the entry point.
const MAX_CHUNKS = 5000;
const validName = (raw: string): string => {
  const name = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 48);
  if (!name) throw new Error("collection name is empty");
  return name;
};
import { isEmptyDocumentText, RAG_KIND_COLLECTIONS } from "./rag-schema.ts";
import {
  listSharedRefs,
  normalizeEmbedText,
  SHARED_COLLECTION,
  type SharedRef,
} from "./rag-shared.ts";
import { store } from "./store.ts";
import { dequantize } from "./vec.ts";
import type { ToolContext } from "./types.ts";

const KIND_BY_COLL = new Map(
  Object.entries(RAG_KIND_COLLECTIONS).map(([k, v]) => [v, k]),
);
const SECRET_KEY = /(secret|token|password|passwd|api[_-]?key|authorization|credential)/i;

type Row = Record<string, unknown>;

async function collectionNames(ctx: ToolContext): Promise<string[]> {
  const s = store(ctx.caps);
  const names = new Set<string>(KIND_BY_COLL.keys());
  const registry = await s.list<{ name?: string }>(["rag", "c"], { limit: 200 });
  for (const r of registry) if (r.value?.name) names.add(r.value.name);
  const data = await s.list<unknown>(["rag", "d"], {
    limit: MAX_CHUNKS,
    keysOnly: true,
  });
  for (const r of data) if (r.key[0]) names.add(r.key[0]);
  return [...names].sort();
}

async function rawRows(
  ctx: ToolContext,
  coll: string,
): Promise<Array<{ keyId: string; value: Row | null }>> {
  const rows = await store(ctx.caps).list<Row>(["rag", "d", coll], {
    limit: MAX_CHUNKS,
  });
  return rows.map((r) => ({
    keyId: r.key[r.key.length - 1] ?? "",
    value: r.value && typeof r.value === "object" ? r.value : null,
  }));
}

/** Deep-copy with secret-looking values redacted and long strings cut. */
export function redactHeaderValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > 300 ? `${value.slice(0, 300)}…(${value.length} chars)` : value;
  }
  if (Array.isArray(value)) {
    return depth > 3
      ? `[${value.length} items]`
      : value.slice(0, 20).map((v) => redactHeaderValue(v, depth + 1));
  }
  if (value && typeof value === "object") {
    if (depth > 3) return "{…}";
    const out: Row = {};
    for (const [k, v] of Object.entries(value as Row)) {
      out[k] = SECRET_KEY.test(k) ? "[redacted]" : redactHeaderValue(v, depth + 1);
    }
    return out;
  }
  return value ?? null;
}

// --- vector key slices -------------------------------------------------------

export interface VecSlices {
  dims: number;
  /** int8 stored values are value/scale; scale is not stored, so
   *  magnitudes are relative to the vector's own max (127 = peak). */
  encoding: "base64-int8";
  stored_chars: number;
  stored_bytes: number;
  min: number;
  max: number;
  mean: number;
  std: number;
  zeros: number;
  saturated: number;
  norm_i8: number;
  /** 8 contiguous slices: energy share + mean |v| + peak + sign balance. */
  slices: Array<{
    from: number;
    to: number;
    energy_share: number;
    mean_abs: number;
    peak: number;
    positive: number;
    negative: number;
  }>;
  /** Strongest dimensions, |v| descending. */
  top_dims: Array<{ dim: number; value: number }>;
  /** 16 bins over [-127, 127]. */
  histogram: number[];
  /** Signed block means, ≤96 points, for waveform/heatmap rendering. */
  series: number[];
  /** Per-block peak |v|, same blocking as series. */
  peaks: number[];
  /** Cube→sphere coordinates: dims grouped as (x,y,z) triples in the
   *  cube [-1,1]³ (int8/127), mapped onto the unit sphere with the
   *  elliptical grid mapping. Points are [x,y,z] on the sphere. */
  sphere: {
    triples: number;
    skipped_zero: number;
    points: number[][];
  };
}

/** Elliptical cube→sphere mapping (Nowell): cube point in [-1,1]³
 *  to the unit sphere, preserving grid lines better than radial
 *  normalization. Exported for tests/reuse. */
export function cubeToSphere(
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  const cx = Math.max(-1, Math.min(1, x));
  const cy = Math.max(-1, Math.min(1, y));
  const cz = Math.max(-1, Math.min(1, z));
  return [
    cx * Math.sqrt(Math.max(0, 1 - (cy * cy) / 2 - (cz * cz) / 2 + (cy * cy * cz * cz) / 3)),
    cy * Math.sqrt(Math.max(0, 1 - (cz * cz) / 2 - (cx * cx) / 2 + (cz * cz * cx * cx) / 3)),
    cz * Math.sqrt(Math.max(0, 1 - (cx * cx) / 2 - (cy * cy) / 2 + (cx * cx * cy * cy) / 3)),
  ];
}

export function vecSlices(vec: unknown): VecSlices | null {
  if (typeof vec !== "string" || !vec) return null;
  let q: Int8Array;
  try {
    q = dequantize(vec);
  } catch {
    return null;
  }
  const n = q.length;
  if (n === 0) return null;
  let min = 127, max = -127, sum = 0, sq = 0, zeros = 0, saturated = 0;
  for (const v of q) {
    min = Math.min(min, v);
    max = Math.max(max, v);
    sum += v;
    sq += v * v;
    if (v === 0) zeros++;
    if (Math.abs(v) >= 127) saturated++;
  }
  const mean = sum / n;
  const slices: VecSlices["slices"] = [];
  const SLICES = 8;
  for (let s = 0; s < SLICES; s++) {
    const from = Math.floor((s * n) / SLICES);
    const to = Math.floor(((s + 1) * n) / SLICES);
    let energy = 0, abs = 0, peak = 0, positive = 0, negative = 0;
    for (let i = from; i < to; i++) {
      energy += q[i] * q[i];
      abs += Math.abs(q[i]);
      peak = Math.max(peak, Math.abs(q[i]));
      if (q[i] > 0) positive++;
      else if (q[i] < 0) negative++;
    }
    slices.push({
      from,
      to,
      energy_share: sq > 0 ? Number((energy / sq).toFixed(4)) : 0,
      mean_abs: to > from ? Number((abs / (to - from)).toFixed(2)) : 0,
      peak,
      positive,
      negative,
    });
  }
  const top_dims = [...q]
    .map((value, dim) => ({ dim, value }))
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, 16);
  const histogram = new Array(16).fill(0) as number[];
  for (const v of q) {
    histogram[Math.min(15, Math.max(0, Math.floor(((v + 127) / 254) * 16)))]++;
  }
  const blocks = Math.min(96, n);
  const series: number[] = [];
  const peaks: number[] = [];
  for (let b = 0; b < blocks; b++) {
    const from = Math.floor((b * n) / blocks);
    const to = Math.max(from + 1, Math.floor(((b + 1) * n) / blocks));
    let s2 = 0, peak = 0;
    for (let i = from; i < to; i++) {
      s2 += q[i];
      peak = Math.max(peak, Math.abs(q[i]));
    }
    series.push(Number((s2 / (to - from)).toFixed(2)));
    peaks.push(peak);
  }
  const triples = Math.floor(n / 3);
  const stride = Math.max(1, Math.ceil(triples / 256));
  const points: number[][] = [];
  let skippedZero = 0;
  for (let t = 0; t < triples; t += stride) {
    const x = q[t * 3] / 127, y = q[t * 3 + 1] / 127, z = q[t * 3 + 2] / 127;
    if (x === 0 && y === 0 && z === 0) {
      skippedZero++;
      continue;
    }
    points.push(cubeToSphere(x, y, z).map((v) => Number(v.toFixed(3))));
  }
  return {
    dims: n,
    encoding: "base64-int8",
    stored_chars: vec.length,
    stored_bytes: n,
    min,
    max,
    mean: Number(mean.toFixed(3)),
    std: Number(Math.sqrt(Math.max(0, sq / n - mean * mean)).toFixed(3)),
    zeros,
    saturated,
    norm_i8: Number(Math.sqrt(sq).toFixed(2)),
    slices,
    top_dims,
    histogram,
    series,
    peaks,
    sphere: { triples, skipped_zero: skippedZero, points },
  };
}

// --- raw record header --------------------------------------------------------

export interface HeaderCheck {
  field: string;
  ok: boolean;
  detail: string;
}

/** Appropriateness checks on the raw header values of one stored row. */
export function headerChecks(
  ctx: ToolContext,
  coll: string,
  keyId: string,
  c: Row,
): HeaderCheck[] {
  const checks: HeaderCheck[] = [];
  const add = (field: string, ok: boolean, detail: string) =>
    checks.push({ field, ok, detail });
  const namespace = ctx.caps?.namespace ?? "shared";
  add("id", c.id === keyId, `id=${String(c.id ?? "∅")} key=${keyId}`);
  if (c.coll !== undefined) {
    add("coll", c.coll === coll, `coll=${String(c.coll)} stored-in=${coll}`);
  }
  const kind = KIND_BY_COLL.get(coll);
  if (kind) add("kind", c.kind === kind, `kind=${String(c.kind ?? "∅")} expected=${kind}`);
  add("doc", typeof c.doc === "string" && !!c.doc, String(c.doc ?? "∅"));
  add("source", typeof c.source === "string" && !!c.source, String(c.source ?? "∅"));
  add(
    "ord",
    typeof c.ord === "number" && Number.isFinite(c.ord) && c.ord >= 0,
    String(c.ord ?? "∅"),
  );
  const at = typeof c.at === "number" ? c.at : 0;
  add(
    "at",
    at > 0 && at <= Date.now() + 86_400_000,
    at ? new Date(at).toISOString() : "∅",
  );
  add(
    "text",
    !isEmptyDocumentText(c.text),
    typeof c.text === "string" ? `${c.text.length} chars` : "not a string",
  );
  const model = typeof c.embed_model === "string" ? c.embed_model : "";
  add("embed_model", !!model && model !== "pending", model || "∅");
  const slices = vecSlices(c.vec);
  add(
    "vec",
    slices !== null,
    slices
      ? `${slices.encoding} ${slices.stored_bytes}B dims=${slices.dims} norm=${slices.norm_i8} zeros=${slices.zeros} saturated=${slices.saturated}`
      : typeof c.vec === "string" && c.vec
      ? "malformed base64"
      : "missing",
  );
  if (slices) {
    add("dims", c.dims === slices.dims, `dims=${String(c.dims ?? "∅")} vec=${slices.dims}`);
    add(
      "vec-energy",
      slices.norm_i8 > 0 && slices.zeros < slices.dims,
      slices.norm_i8 === 0 ? "all-zero vector" : `${slices.zeros}/${slices.dims} zero dims`,
    );
  }
  add(
    "hash",
    typeof c.hash === "string" && !!c.hash,
    typeof c.hash === "string" ? c.hash.slice(0, 32) : "∅",
  );
  const scope = (c.scope ?? {}) as Row;
  if (kind) {
    add(
      "scope.namespace",
      scope.namespace === namespace,
      `scope=${String(scope.namespace ?? "∅")} caller=${namespace}`,
    );
  }
  return checks;
}

function headerFields(c: Row) {
  const fields: Array<{
    name: string;
    type: string;
    size: number;
    value: unknown;
  }> = [];
  for (const [name, value] of Object.entries(c)) {
    const size = typeof value === "string"
      ? value.length
      : JSON.stringify(value ?? null)?.length ?? 0;
    fields.push({
      name,
      type: Array.isArray(value) ? "array" : value === null ? "null" : typeof value,
      size,
      // vec/text bodies are summarized, never dumped whole.
      value: name === "vec"
        ? typeof value === "string"
          ? `${value.slice(0, 48)}…(${value.length} chars)`
          : value ?? null
        : name === "text"
        ? typeof value === "string"
          ? `${value.slice(0, 240)}${value.length > 240 ? `…(${value.length} chars)` : ""}`
          : value ?? null
        : redactHeaderValue(value),
    });
  }
  return fields.sort((a, b) => a.name.localeCompare(b.name));
}

function entrySummary(ctx: ToolContext, coll: string, keyId: string, c: Row) {
  const checks = headerChecks(ctx, coll, keyId, c);
  const slices = vecSlices(c.vec);
  return {
    collection: coll,
    id: String(c.id ?? keyId),
    key_id: keyId,
    doc: c.doc ?? null,
    source: c.source ?? null,
    ord: c.ord ?? null,
    kind: c.kind ?? null,
    embed_model: c.embed_model ?? null,
    dims: c.dims ?? null,
    chars: typeof c.text === "string" ? c.text.length : 0,
    at: typeof c.at === "number" ? new Date(c.at).toISOString() : null,
    hash: typeof c.hash === "string" ? c.hash.slice(0, 32) : null,
    header_ok: checks.every((x) => x.ok),
    header_problems: checks.filter((x) => !x.ok).map((x) => `${x.field}: ${x.detail}`),
    // Compact slice strip for the duplicate list visualization.
    series: slices?.series ?? [],
    peaks: slices?.peaks ?? [],
  };
}

// --- duplicate entries ---------------------------------------------------------

export interface DuplicatesQuery {
  collection?: string;
  limit?: number;
  offset?: number;
}

/** Duplicate index entries, two kinds:
 *  - exact copies: identical normalized text still stored as full rows
 *    in more than one place (within one index or across indexes);
 *  - shared: already deduped — one rag-shared row plus every index
 *    reference pointing at it (broken references flagged). */
export async function ragAdminDuplicates(
  ctx: ToolContext,
  query: DuplicatesQuery = {},
) {
  const limit = Math.max(1, Math.min(100, Math.round(query.limit ?? 25)));
  const offset = Math.max(0, Math.round(query.offset ?? 0));
  const only = query.collection ? validName(query.collection) : null;
  const names = (await collectionNames(ctx)).filter((n) =>
    n !== SHARED_COLLECTION && (!only || n === only)
  );
  const groups = new Map<string, Array<{ coll: string; keyId: string; c: Row }>>();
  let scanned = 0;
  for (const coll of names) {
    for (const row of await rawRows(ctx, coll)) {
      if (!row.value || isEmptyDocumentText(row.value.text)) continue;
      scanned++;
      const key = normalizeEmbedText(String(row.value.text));
      groups.set(key, [...(groups.get(key) ?? []), { coll, keyId: row.keyId, c: row.value }]);
    }
  }
  const exact = [...groups.entries()]
    .filter(([, g]) => g.length > 1)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([text, g]) => {
      const keeper = g.find((r) => r.c.hash === r.keyId) ??
        [...g].sort((a, b) => Number(a.c.at ?? 0) - Number(b.c.at ?? 0))[0];
      return {
        kind: "exact-copies" as const,
        copies: g.length,
        collections: [...new Set(g.map((r) => r.coll))],
        cross_index: new Set(g.map((r) => r.coll)).size > 1,
        text_preview: text.slice(0, 240),
        chars: text.length,
        keeper: { collection: keeper.coll, id: keeper.keyId },
        entries: g.map((r) => entrySummary(ctx, r.coll, r.keyId, r.c)),
      };
    });

  // Already-deduped: shared rows + their references.
  const refs = await listSharedRefs(ctx);
  const refsByShared = new Map<string, SharedRef[]>();
  for (const ref of refs) {
    if (only && ref.collection !== only) continue;
    refsByShared.set(ref.shared_id, [...(refsByShared.get(ref.shared_id) ?? []), ref]);
  }
  const sharedRows = new Map(
    (await rawRows(ctx, SHARED_COLLECTION))
      .filter((r) => r.value)
      .map((r) => [r.keyId, r.value as Row]),
  );
  const shared = [...refsByShared.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([sharedId, rs]) => {
      const row = sharedRows.get(sharedId);
      const referencedBy = (
        (row?.meta as Row | undefined)?.shared as Row | undefined
      )?.referenced_by;
      return {
        kind: "shared" as const,
        shared_id: sharedId,
        copies: rs.length,
        collections: [...new Set(rs.map((r) => r.collection))],
        cross_index: new Set(rs.map((r) => r.collection)).size > 1,
        broken: !row,
        text_preview: typeof row?.text === "string"
          ? normalizeEmbedText(row.text).slice(0, 240)
          : "(shared row missing — broken references)",
        chars: typeof row?.text === "string" ? row.text.length : 0,
        referenced_by_recorded: Array.isArray(referencedBy) ? referencedBy.length : null,
        shared_entry: row ? entrySummary(ctx, SHARED_COLLECTION, sharedId, row) : null,
        references: rs.map((r) => ({
          collection: r.collection,
          id: r.id,
          doc: r.doc ?? null,
          source: r.source ?? null,
          ord: r.ord ?? null,
          kind: r.kind ?? null,
          at: r.at ? new Date(r.at).toISOString() : null,
        })),
      };
    });

  return {
    scanned,
    exact_groups: exact.length,
    exact_rows: exact.reduce((n, g) => n + g.copies, 0),
    shared_groups: shared.length,
    references: refs.length,
    broken_shared_groups: shared.filter((g) => g.broken).length,
    offset,
    limit,
    exact: exact.slice(offset, offset + limit),
    shared: shared.slice(offset, offset + limit),
  };
}

// --- single raw record -----------------------------------------------------------

export interface RecordQuery {
  collection: string;
  id: string;
}

/** Raw record header + checks + vector key slices for one stored row.
 *  Falls back to a shared-reference record when no full row exists. */
export async function ragAdminRecord(ctx: ToolContext, query: RecordQuery) {
  const coll = validName(query.collection);
  const id = String(query.id ?? "").trim();
  if (!id) throw new Error("id is required");
  const s = store(ctx.caps);
  const row = await s.get<Row>(["rag", "d", coll, id]);
  if (row && typeof row === "object") {
    const checks = headerChecks(ctx, coll, id, row);
    return {
      found: true,
      record_kind: coll === SHARED_COLLECTION ? "shared-row" : "chunk-row",
      storage_key: `rag/d/${coll}/${id}`,
      collection: coll,
      id,
      header_ok: checks.every((x) => x.ok),
      checks,
      fields: headerFields(row),
      vec: vecSlices(row.vec),
      text_preview: typeof row.text === "string" ? row.text.slice(0, 2000) : "",
    };
  }
  const ref = await s.get<SharedRef>(["rag", "ref", coll, id]);
  if (ref) {
    const shared = await s.get<Row>(["rag", "d", SHARED_COLLECTION, ref.shared_id]);
    return {
      found: true,
      record_kind: "shared-reference",
      storage_key: `rag/ref/${coll}/${id}`,
      collection: coll,
      id,
      header_ok: !!shared,
      checks: [{
        field: "shared_id",
        ok: !!shared,
        detail: shared
          ? `resolves to rag/d/${SHARED_COLLECTION}/${ref.shared_id}`
          : `broken: no shared row ${ref.shared_id}`,
      }],
      fields: headerFields(ref as unknown as Row),
      vec: shared ? vecSlices(shared.vec) : null,
      shared: shared
        ? {
          storage_key: `rag/d/${SHARED_COLLECTION}/${ref.shared_id}`,
          fields: headerFields(shared),
          checks: headerChecks(ctx, SHARED_COLLECTION, ref.shared_id, shared),
        }
        : null,
      text_preview: typeof shared?.text === "string" ? shared.text.slice(0, 2000) : "",
    };
  }
  return {
    found: false,
    record_kind: null,
    storage_key: `rag/d/${coll}/${id}`,
    collection: coll,
    id,
    header_ok: false,
    checks: [{ field: "exists", ok: false, detail: "no chunk row or shared reference at this key" }],
    fields: [],
    vec: null,
    text_preview: "",
  };
}
