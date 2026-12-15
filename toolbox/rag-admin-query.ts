// Embeddings admin: validity audit + cleanup of invalid rows/indexes,
// and an assortment of query tools/views over stored embeddings.
//
// Invalid rows are rows search can never use correctly: empty text,
// missing/malformed vector, dims that disagree with the vector, pending
// or missing embed model, wrong namespace/kind for the collection, id
// that disagrees with its key, missing doc/source, duplicate content.
// Invalid indexes are registry rows with unusable names and custom
// collections left empty (or all-invalid) — they show in every listing
// while holding nothing. Cleanup is dry-run by default at the route;
// here `apply` actually deletes, and prunes live file-index records
// that point at removed chunks.

import { MAX_CHUNKS, validName } from "./rag.ts";
import {
  isEmptyDocumentText,
  RAG_KIND_COLLECTIONS,
  type RagKind,
} from "./rag-schema.ts";
import { store } from "./store.ts";
import { listSharedRefs, SHARED_COLLECTION } from "./rag-shared.ts";
import { cosineI8, dequantize } from "./vec.ts";
import type { ToolContext } from "./types.ts";

const KIND_BY_COLL = new Map(
  Object.entries(RAG_KIND_COLLECTIONS).map(([k, v]) => [v, k as RagKind]),
);

interface RawRow {
  coll: string;
  keyId: string;
  value: Record<string, unknown> | null;
}

async function rawCollections(ctx: ToolContext): Promise<string[]> {
  const s = store(ctx.caps);
  const names = new Set<string>(KIND_BY_COLL.keys());
  const registry = await s.list<{ name?: string }>(["rag", "c"], { limit: 200 });
  for (const r of registry) {
    if (r.value?.name) names.add(r.value.name);
    const keyName = r.key[r.key.length - 1];
    if (keyName) names.add(keyName);
  }
  // Collections that exist only as chunk rows (registry row lost).
  const data = await s.list<unknown>(["rag", "d"], {
    limit: MAX_CHUNKS,
    keysOnly: true,
  });
  for (const r of data) if (r.key[0]) names.add(r.key[0]);
  return [...names].sort();
}

async function rawRows(ctx: ToolContext, coll: string): Promise<RawRow[]> {
  const rows = await store(ctx.caps).list<Record<string, unknown>>(
    ["rag", "d", coll],
    { limit: MAX_CHUNKS },
  );
  return rows.map((r) => ({
    coll,
    keyId: r.key[r.key.length - 1] ?? "",
    value: (r.value && typeof r.value === "object") ? r.value : null,
  }));
}

/** Duplicate content keeper: the row whose id is its content hash,
 *  else the earliest — alphabetical key order must not evict the
 *  original in favour of a later copy. */
export function duplicateKeyIds(rows: RawRow[]): Set<string> {
  const groups = new Map<string, RawRow[]>();
  for (const row of rows) {
    if (!row.value) continue;
    const k = `${row.coll}\0${String(row.value.doc ?? "")}\0${String(row.value.ord ?? "")}\0${String(row.value.text ?? "")}`;
    groups.set(k, [...(groups.get(k) ?? []), row]);
  }
  const dupes = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keeper = group.find((r) => r.value?.hash === r.keyId) ??
      [...group].sort((a, b) =>
        Number(a.value?.at ?? 0) - Number(b.value?.at ?? 0)
      )[0];
    for (const r of group) if (r !== keeper) dupes.add(r.keyId);
  }
  return dupes;
}

export function invalidReasons(
  ctx: ToolContext,
  row: RawRow,
  duplicateIds: Set<string>,
): string[] {
  const c = row.value;
  if (!c) return ["not-an-object"];
  const reasons: string[] = [];
  const namespace = ctx.caps?.namespace ?? "shared";
  if (typeof c.id !== "string" || !c.id) reasons.push("missing-id");
  else if (c.id !== row.keyId) reasons.push("id-key-mismatch");
  if (isEmptyDocumentText(c.text)) reasons.push("empty-text");
  if (typeof c.doc !== "string" || !c.doc) reasons.push("missing-doc");
  if (typeof c.source !== "string" || !c.source) reasons.push("missing-source");
  if (typeof c.ord !== "number" || !Number.isFinite(c.ord)) {
    reasons.push("bad-ord");
  }
  if (typeof c.at !== "number" || !(c.at > 0)) reasons.push("bad-timestamp");
  const model = typeof c.embed_model === "string" ? c.embed_model : "";
  if (!model || model === "pending") reasons.push("unembedded");
  let vecLen = 0;
  if (typeof c.vec !== "string" || !c.vec) reasons.push("missing-vector");
  else {
    try {
      vecLen = dequantize(c.vec).length;
      if (vecLen === 0) reasons.push("empty-vector");
    } catch {
      reasons.push("malformed-vector");
    }
  }
  if (vecLen > 0 && c.dims !== vecLen) reasons.push("dims-mismatch");
  const kind = KIND_BY_COLL.get(row.coll);
  if (kind) {
    if (c.kind !== kind) reasons.push("kind-mismatch");
    const scope = c.scope as { namespace?: string } | undefined;
    if (scope?.namespace !== namespace) reasons.push("wrong-namespace");
    if (c.coll && c.coll !== row.coll) reasons.push("collection-mismatch");
  }
  if (duplicateIds.has(row.keyId)) reasons.push("duplicate-content");
  return reasons;
}

export interface RagAudit {
  namespace: string;
  collections: Array<{
    name: string;
    rows: number;
    valid: number;
    invalid: number;
    reasons: Record<string, number>;
    invalid_index: boolean;
    index_reasons: string[];
  }>;
  invalid_rows: Array<{
    collection: string;
    id: string;
    reasons: string[];
    doc: string | null;
    descriptor: string | null;
  }>;
  invalid_indexes: string[];
  references: number;
  broken_references: number;
  totals: { rows: number; valid: number; invalid: number; indexes: number };
}

export async function ragAdminAudit(ctx: ToolContext): Promise<RagAudit> {
  const s = store(ctx.caps);
  const registry = await s.list<{ name?: string }>(["rag", "c"], { limit: 200 });
  const registryNames = new Map<string, string[]>();
  for (const r of registry) {
    const keyName = r.key[r.key.length - 1] ?? "";
    const reasons: string[] = [];
    if (!r.value || typeof r.value !== "object") reasons.push("registry-not-object");
    else if (!r.value.name) reasons.push("registry-missing-name");
    else if (r.value.name !== keyName) reasons.push("registry-name-mismatch");
    try {
      if (keyName) validName(keyName);
    } catch {
      reasons.push("registry-invalid-name");
    }
    if (reasons.length) registryNames.set(keyName, reasons);
  }

  const collections: RagAudit["collections"] = [];
  const invalidRows: RagAudit["invalid_rows"] = [];
  const invalidIndexes: string[] = [];
  let totalRows = 0, totalValid = 0;
  for (const name of await rawCollections(ctx)) {
    const rows = await rawRows(ctx, name);
    const seen = duplicateKeyIds(rows);
    const reasonsCount: Record<string, number> = {};
    let valid = 0;
    for (const row of rows) {
      const reasons = invalidReasons(ctx, row, seen);
      if (reasons.length === 0) valid++;
      else {
        for (const r of reasons) reasonsCount[r] = (reasonsCount[r] ?? 0) + 1;
        if (invalidRows.length < 500) {
          const meta = (row.value?.meta ?? {}) as Record<string, unknown>;
          invalidRows.push({
            collection: name,
            id: row.keyId,
            reasons,
            doc: typeof row.value?.doc === "string" ? row.value.doc : null,
            descriptor: typeof meta.descriptor === "string"
              ? meta.descriptor
              : null,
          });
        }
      }
    }
    const indexReasons = [...(registryNames.get(name) ?? [])];
    const isKind = KIND_BY_COLL.has(name);
    if (!isKind && name !== SHARED_COLLECTION && rows.length === 0) indexReasons.push("empty-index");
    if (!isKind && rows.length > 0 && valid === 0) {
      indexReasons.push("all-rows-invalid");
    }
    const invalidIndex = indexReasons.length > 0;
    if (invalidIndex) invalidIndexes.push(name);
    totalRows += rows.length;
    totalValid += valid;
    if (rows.length > 0 || invalidIndex || isKind) {
      collections.push({
        name,
        rows: rows.length,
        valid,
        invalid: rows.length - valid,
        reasons: reasonsCount,
        invalid_index: invalidIndex,
        index_reasons: indexReasons,
      });
    }
  }
  const refs = await listSharedRefs(ctx);
  let brokenRefs = 0;
  for (const ref of refs) {
    if (!(await s.get(["rag", "d", SHARED_COLLECTION, ref.shared_id]))) {
      brokenRefs++;
    }
  }
  return {
    namespace: ctx.caps?.namespace ?? "shared",
    references: refs.length,
    broken_references: brokenRefs,
    collections,
    invalid_rows: invalidRows,
    invalid_indexes: invalidIndexes,
    totals: {
      rows: totalRows,
      valid: totalValid,
      invalid: totalRows - totalValid,
      indexes: collections.length,
    },
  };
}

/** Remove invalid rows and invalid/empty custom indexes. Kind
 *  collections themselves are never deleted, only their bad rows. */
export async function ragAdminCleanup(
  ctx: ToolContext,
  opts: { apply?: boolean } = {},
) {
  const audit = await ragAdminAudit(ctx);
  const s = store(ctx.caps);
  let removedRows = 0;
  const removedIndexes: string[] = [];
  if (opts.apply) {
    // Re-scan so deletion uses full row identity, not the capped report.
    for (const name of await rawCollections(ctx)) {
      const rows = await rawRows(ctx, name);
      const seen = duplicateKeyIds(rows);
      const badKeys: string[][] = [];
      let valid = 0;
      for (const row of rows) {
        if (invalidReasons(ctx, row, seen).length) {
          badKeys.push(["rag", "d", name, row.keyId]);
        } else valid++;
      }
      if (badKeys.length) {
        await s.delMany(badKeys);
        removedRows += badKeys.length;
      }
      const isKind = KIND_BY_COLL.has(name);
      if (!isKind && valid === 0) {
        await s.del(["rag", "c", name]);
        removedIndexes.push(name);
      }
    }
    // Remove references whose shared row is gone.
    for (const ref of await listSharedRefs(ctx)) {
      if (!(await s.get(["rag", "d", SHARED_COLLECTION, ref.shared_id]))) {
        await s.del(["rag", "ref", ref.collection, ref.id]);
      }
    }
    // Prune live file-index records pointing at removed chunks.
    const records = await s.list<{ ids?: string[]; coll?: string }>(
      ["rag", "file"],
      { limit: 2000 },
    );
    for (const r of records) {
      const ids = r.value?.ids ?? [];
      if (!ids.length) continue;
      const coll = r.value?.coll ?? "rag-code";
      const alive: string[] = [];
      for (const id of ids) {
        if (await s.get(["rag", "d", coll, id])) alive.push(id);
      }
      if (alive.length !== ids.length) {
        if (alive.length === 0) await s.del(["rag", "file", ...r.key]);
        else await s.put(["rag", "file", ...r.key], { ...r.value, ids: alive });
      }
    }
  }
  return {
    applied: opts.apply === true,
    would_remove_rows: audit.totals.invalid,
    removed_rows: removedRows,
    would_remove_indexes: audit.invalid_indexes.filter(
      (n) => !KIND_BY_COLL.has(n),
    ),
    removed_indexes: removedIndexes,
    audit,
  };
}

// --- query assortment ---------------------------------------------------------

export type RagQueryMode =
  | "text" | "regex" | "descriptor" | "path" | "project" | "model"
  | "kind" | "facet" | "invalid" | "duplicates" | "stale-model"
  | "largest" | "newest" | "oldest" | "by-doc" | "group" | "similar"
  | "neighbors";

export interface RagQuery {
  mode?: string;
  q?: string;
  collection?: string;
  group_by?: string;
  limit?: number;
}

interface Flat {
  coll: string;
  c: Record<string, unknown>;
  keyId: string;
}

const metaOf = (c: Record<string, unknown>) =>
  (c.meta && typeof c.meta === "object" ? c.meta : {}) as Record<string, unknown>;
const ctxOf = (c: Record<string, unknown>) =>
  (metaOf(c).context && typeof metaOf(c).context === "object"
    ? metaOf(c).context
    : {}) as Record<string, unknown>;

function present({ coll, c, keyId }: Flat, score?: number) {
  const meta = metaOf(c);
  const x = ctxOf(c);
  const links = (c.links ?? {}) as Record<string, unknown>;
  const path = String(x.path ?? links.filePath ?? c.doc ?? "");
  return {
    id: String(c.id ?? keyId),
    collection: coll,
    kind: c.kind ?? null,
    facet: meta.facet ?? null,
    descriptor: meta.descriptor ?? links.symbol ?? null,
    context: {
      solution: x.solution ?? (path.startsWith("github/") ? "github" : "workspace"),
      project: x.project ?? (path.split("/")[0] || "(root)"),
      path,
      filename: x.filename ?? path.split("/").pop() ?? path,
      descriptor: meta.descriptor ?? links.symbol ?? null,
    },
    doc: c.doc ?? null,
    source: c.source ?? null,
    ord: c.ord ?? null,
    embed_model: c.embed_model ?? null,
    dims: c.dims ?? null,
    chars: typeof c.text === "string" ? c.text.length : 0,
    at: typeof c.at === "number" ? new Date(c.at).toISOString() : null,
    ...(score !== undefined ? { score: Number(score.toFixed(4)) } : {}),
    text: typeof c.text === "string" ? c.text.slice(0, 800) : "",
  };
}

export async function ragAdminQuery(ctx: ToolContext, query: RagQuery = {}) {
  const mode = (query.mode ?? "text") as RagQueryMode;
  const q = (query.q ?? "").trim();
  const limit = Math.max(1, Math.min(200, Math.round(query.limit ?? 50)));
  const names = query.collection
    ? [validName(query.collection)]
    : await rawCollections(ctx);
  const flat: Flat[] = [];
  for (const coll of names) {
    for (const row of await rawRows(ctx, coll)) {
      if (row.value) flat.push({ coll, c: row.value, keyId: row.keyId });
    }
  }
  const hay = (f: Flat) =>
    `${f.c.text ?? ""} ${f.c.doc ?? ""} ${f.c.source ?? ""} ${metaOf(f.c).descriptor ?? ""}`;
  let out: Flat[] = flat;
  let scores = new Map<Flat, number>();

  switch (mode) {
    case "text":
      out = flat.filter((f) => hay(f).toLowerCase().includes(q.toLowerCase()));
      break;
    case "regex": {
      const re = new RegExp(q, "i");
      out = flat.filter((f) => re.test(hay(f)));
      break;
    }
    case "descriptor":
      out = flat.filter((f) =>
        String(metaOf(f.c).descriptor ?? "").toLowerCase()
          .includes(q.toLowerCase())
      );
      break;
    case "path":
      out = flat.filter((f) =>
        String(ctxOf(f.c).path ?? f.c.doc ?? "").toLowerCase()
          .includes(q.toLowerCase())
      );
      break;
    case "project":
      out = flat.filter((f) =>
        String(ctxOf(f.c).project ?? "").toLowerCase() === q.toLowerCase() ||
        String(ctxOf(f.c).solution ?? "").toLowerCase() === q.toLowerCase()
      );
      break;
    case "model":
      out = flat.filter((f) => String(f.c.embed_model ?? "") === q);
      break;
    case "kind":
      out = flat.filter((f) => String(f.c.kind ?? "") === q);
      break;
    case "facet":
      out = flat.filter((f) => String(metaOf(f.c).facet ?? "") === q);
      break;
    case "invalid": {
      const dupes = duplicateKeyIds(
        flat.map((f) => ({ coll: f.coll, keyId: f.keyId, value: f.c })),
      );
      out = flat.filter((f) =>
        invalidReasons(ctx, { coll: f.coll, keyId: f.keyId, value: f.c }, dupes)
          .length > 0
      );
      break;
    }
    case "duplicates": {
      const seen = new Map<string, Flat[]>();
      for (const f of flat) {
        const k = `${f.coll}\0${f.c.doc}\0${f.c.ord}\0${f.c.text}`;
        seen.set(k, [...(seen.get(k) ?? []), f]);
      }
      out = [...seen.values()].filter((g) => g.length > 1).flat();
      break;
    }
    case "stale-model": {
      // Everything not embedded by the dominant (most common) model.
      const counts = new Map<string, number>();
      for (const f of flat) {
        const m = String(f.c.embed_model ?? "");
        counts.set(m, (counts.get(m) ?? 0) + 1);
      }
      const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      out = flat.filter((f) => String(f.c.embed_model ?? "") !== dominant);
      break;
    }
    case "largest":
      out = [...flat].sort((a, b) =>
        String(b.c.text ?? "").length - String(a.c.text ?? "").length
      );
      break;
    case "newest":
      out = [...flat].sort((a, b) => Number(b.c.at ?? 0) - Number(a.c.at ?? 0));
      break;
    case "oldest":
      out = [...flat].sort((a, b) => Number(a.c.at ?? 0) - Number(b.c.at ?? 0));
      break;
    case "by-doc":
      out = flat.filter((f) => String(f.c.doc ?? "") === q)
        .sort((a, b) => Number(a.c.ord ?? 0) - Number(b.c.ord ?? 0));
      break;
    case "neighbors": {
      const target = flat.find((f) => String(f.c.id ?? f.keyId) === q);
      out = target
        ? flat.filter((f) =>
          f.coll === target.coll && f.c.doc === target.c.doc
        ).sort((a, b) => Number(a.c.ord ?? 0) - Number(b.c.ord ?? 0))
        : [];
      break;
    }
    case "similar": {
      const target = flat.find((f) => String(f.c.id ?? f.keyId) === q);
      if (!target || typeof target.c.vec !== "string") {
        out = [];
        break;
      }
      const tv = dequantize(target.c.vec);
      scores = new Map(
        flat.filter((f) => f !== target && typeof f.c.vec === "string")
          .map((f) => {
            const v = dequantize(f.c.vec as string);
            return [f, v.length === tv.length ? cosineI8(tv, v) : -1] as const;
          }),
      );
      out = [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
      break;
    }
    case "group": {
      const by = query.group_by ?? q ?? "collection";
      const groups = new Map<string, { count: number; chars: number }>();
      for (const f of flat) {
        const meta = metaOf(f.c);
        const x = ctxOf(f.c);
        const key = String(
          by === "collection" ? f.coll
          : by === "model" ? f.c.embed_model ?? "(none)"
          : by === "kind" ? f.c.kind ?? "(none)"
          : by === "facet" ? meta.facet ?? "(none)"
          : by === "project" ? x.project ?? "(root)"
          : by === "solution" ? x.solution ?? "workspace"
          : by === "dims" ? f.c.dims ?? 0
          : by === "doc" ? f.c.doc ?? "(none)"
          : f.coll,
        );
        const g = groups.get(key) ?? { count: 0, chars: 0 };
        g.count++;
        g.chars += typeof f.c.text === "string" ? f.c.text.length : 0;
        groups.set(key, g);
      }
      return {
        mode,
        group_by: by,
        scanned: flat.length,
        groups: [...groups.entries()]
          .map(([key, v]) => ({ key, ...v }))
          .sort((a, b) => b.count - a.count)
          .slice(0, limit),
      };
    }
    default:
      throw new Error(`unknown rag query mode: ${mode}`);
  }
  return {
    mode,
    q,
    scanned: flat.length,
    total: out.length,
    returned: Math.min(limit, out.length),
    results: out.slice(0, limit).map((f) => present(f, scores.get(f))),
  };
}
