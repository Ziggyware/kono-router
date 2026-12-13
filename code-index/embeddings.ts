/**
 * Local agentic embeddings engine (zero network / zero API keys, deterministic).
 *
 * Combines:
 *  - camelCase/snake_case subword + word-bigram + char-3-gram hashing into 512 dims
 *  - Okapi IDF weighting + 1-hop call-graph vector smoothing
 *  - Int8-quantized binary cache (re-normalised on load so dot == cosine)
 *  - Hybrid ranking: 0.55 cosine + 0.35 normalised BM25 + 0.10 exact/structural boost
 *  - MMR diversification and byte-budgeted source-slice packing (default 4096 B)
 */
import type { CodeIndexData, EmbeddingMeta, QueryHit, SymbolRecord } from "./types.ts";
import { FEATURE_RULES } from "./features.ts";
import { sliceUtf8, type SourceMap } from "./utf8.ts";

const RULE_KEYWORDS = new Map(FEATURE_RULES.map((r) => [r.id, r.keywords.join(" ")]));
const testCaseMaps = new WeakMap<CodeIndexData, Map<string, CodeIndexData["testCases"][number]>>();

export const DIM = 512;
// Every row is L2-normalised, so max|v_d| <= 1: scale 127 is the largest fixed int8 scale
// that never clips sparse vectors (unlike 2048, which clipped anything > 127/2048 = 0.062).
const QUANT_SCALE = 127;
const STOP = new Set([
  "the", "and", "for", "with", "from", "that", "this", "return", "const", "let", "var", "function", "async", "await",
  "true", "false", "null", "undefined", "void", "string", "number", "boolean", "unknown", "any", "new", "typeof", "else",
]);

export interface WeightedToken { token: string; weight: number }

export function splitIdentifiers(text: string): string[] {
  return text
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOP.has(w) && !/^\d+$/.test(w));
}

// Pure-function memo: the same words recur across thousands of docs
// (Packet G profile — stemming/token hashing dominated buildEmbeddings).
const stemCache = new Map<string, string>();
export function stemWord(w: string): string {
  const hit = stemCache.get(w);
  if (hit !== undefined) return hit;
  const out = stemWordUncached(w);
  if (stemCache.size > 100_000) stemCache.clear();
  stemCache.set(w, out);
  return out;
}

function stemWordUncached(w: string): string {
  if (w.length < 4) return w;
  if (/ies$/.test(w) && w.length >= 5) return w.slice(0, -3) + "y";
  if (/tion$/.test(w) && w.length >= 7) return w.slice(0, -3); // promotion -> promot
  if (/ers$|ors$/.test(w) && w.length >= 6) return stemWord(w.slice(0, -1));
  if (/er$|or$/.test(w) && w.length >= 5) {
    const b = w.slice(0, -2);
    return /([a-z])\1$/.test(b) && !/[ls]$/.test(b) ? b.slice(0, -1) : b; // handler -> handl, runner -> run
  }
  if (/ing$/.test(w) && w.length >= 6) {
    const b = w.slice(0, -3);
    return /([a-z])\1$/.test(b) && !/[ls]$/.test(b) ? b.slice(0, -1) : b;
  }
  if (/ied$/.test(w) && w.length >= 5) return w.slice(0, -3) + "y";
  if (/ed$/.test(w) && w.length >= 5) return w.slice(0, -2); // handled -> handl (+ handle token below)
  if (/s$/.test(w) && !/ss$/.test(w) && w.length >= 4) return w.slice(0, -1);
  return w;
}

export function lexicalTokens(text: string): WeightedToken[] {
  const words = splitIdentifiers(text);
  const out: WeightedToken[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    out.push({ token: `w:${w}`, weight: 1 });
    const st = stemWord(w);
    if (st !== w) out.push({ token: `s:${st}`, weight: 0.85 });
    if (/ed$/.test(w) && w.length >= 5) out.push({ token: `s:${w.slice(0, -1)}`, weight: 0.8 }); // handled -> handle
    if (/er$|or$|ers$|ors$/.test(w) && w.length >= 5) out.push({ token: `s:${w.replace(/s$/, "").slice(0, -1)}`, weight: 0.8 }); // handler -> handle
    if (i + 1 < words.length) out.push({ token: `b:${w}_${words[i + 1]}`, weight: 1.25 });
    if (w.length >= 4) {
      const padded = `^${w}$`;
      const seen = new Set<string>();
      for (let j = 0; j + 3 <= padded.length; j++) {
        const g = padded.slice(j, j + 3);
        if (!seen.has(g)) { seen.add(g); out.push({ token: `c:${g}`, weight: 0.32 }); }
      }
    }
  }
  return out;
}

function stringLits(source: string): string {
  const lits: string[] = [];
  for (const m of source.slice(0, 4000).matchAll(/"([^"\n]{3,90})"|'([^'\n]{3,90})'|`([^`\n]{3,90})`/g)) {
    const s = m[1] ?? m[2] ?? m[3] ?? "";
    if (/[a-zA-Z]{3}/.test(s)) lits.push(s);
  }
  return lits.slice(0, 40).join(" ");
}

export function docText(
  docId: string,
  data: CodeIndexData,
  sources: SourceMap,
): WeightedToken[] {
  const out: WeightedToken[] = [];
  // Field-capped weighting: a long doc comment or many string literals must not drown out
  // the symbol's own identifier, signature, routes and feature tags in the L2-normalised vector.
  const pushText = (t: string, mult = 1, cap = Infinity) => {
    if (!t) return;
    const toks = lexicalTokens(t);
    let raw = 0;
    for (const x of toks) raw += x.weight * x.weight;
    const l2Mass = Math.sqrt(raw);
    const budget = cap * mult;
    const scale = l2Mass > budget ? budget / l2Mass : mult;
    for (const x of toks) out.push({ token: x.token, weight: x.weight * scale });
  };
  const pushTag = (prefix: string, val: string, weight: number) => {
    for (const w of splitIdentifiers(val)) out.push({ token: `${prefix}:${w}`, weight });
  };
  const nameOf = (id: string) => data.symbols[id]?.name ?? id;

  if (docId.startsWith("sym:")) {
    const s = data.symbols[docId.slice(4)];
    if (!s) return out;
    pushText(s.name.replace(/\./g, " "), 2.2, 4);
    pushTag("kind", s.kind, 0.6);
    pushText(s.signature, 0.8, 3.5);
    pushText(s.doc, 1.3, 3.2);
    pushText(s.section, 1.1, 2.2);
    pushText(s.file, 1.0, 2.4);
    for (const r of s.routes) pushTag("route", r, 2.2);
    for (const t of s.tools) pushTag("tool", t, 1.8);
    s.features.forEach((f, i) => pushTag("feat", f, 1.6 / (1 + i * 0.6)));
    const src = sliceUtf8(sources.get(s.file), s.startByte, s.endByte, 4096);
    if (src) pushText(stringLits(src), 0.8, 3.2);
    pushText(s.calls.slice(0, 12).map(nameOf).join(" "), 0.45, 2.2);
    for (const c of s.calls.slice(0, 14)) pushTag("call", nameOf(c), 0.45);
    for (const c of s.callers.slice(0, 10)) pushTag("caller", nameOf(c), 0.3);
    for (const r of s.captureRefs.slice(0, 12)) pushTag("uses", r.name, 0.25);
  } else if (docId.startsWith("file:")) {
    const f = data.files[docId.slice(5)];
    if (!f) return out;
    pushText(f.path, 2);
    pushText(f.summary, 1.4);
    pushText(f.sections.map((s) => s.title).join(" "), 1);
    pushText(f.exports.join(" "), 0.9);
    pushText(f.providesGlobals.join(" "), 0.7);
    f.features.forEach((feat, i) => pushTag("feat", feat, 1.8 / (1 + i * 0.6)));
  } else if (docId.startsWith("feat:")) {
    const feat = data.features[docId.slice(5)];
    if (!feat) return out;
    pushText(`${feat.id} ${feat.title}`, 2.4);
    pushText(feat.summary, 1.5);
    pushText(feat.entryPoints.join(" "), 1.4);
    pushText(RULE_KEYWORDS.get(feat.id) ?? "", 1.6);
    pushText(feat.files.slice(0, 10).map((f) => f.path).join(" "), 0.9);
    pushText(feat.symbols.slice(0, 24).map((id) => nameOf(id)).join(" "), 1.1);
  } else if (docId.startsWith("test:")) {
    const key = docId.slice(5);
    // Per-data lookup map: a linear find per test doc was O(tests^2).
    let byKey = testCaseMaps.get(data);
    if (!byKey) {
      byKey = new Map();
      for (const t of data.testCases) {
        const k = `${t.file} :: ${t.name}`;
        if (!byKey.has(k)) byKey.set(k, t); // first wins, like Array.find
      }
      testCaseMaps.set(data, byKey);
    }
    const tc = byKey.get(key);
    if (!tc) return out;
    pushText(`${tc.file} ${tc.name}`, 2);
    const sym = data.symbols[tc.symbolId];
    if (sym) {
      pushText(sym.calls.map(nameOf).join(" "), 1);
      for (const r of sym.routes) pushTag("route", r, 1.8);
      tc.features.forEach((f, i) => pushTag("feat", f, 1.5 / (1 + i * 0.6)));
    }
  }
  return out;
}

const hashCache = new Map<string, number>();
function hash32(str: string): number {
  const hit = hashCache.get(str);
  if (hit !== undefined) return hit;
  const out = hash32Uncached(str);
  if (hashCache.size > 200_000) hashCache.clear();
  hashCache.set(str, out);
  return out;
}

function hash32Uncached(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function l2(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

export interface EmbeddingsIndex {
  meta: EmbeddingMeta;
  vectors: Float32Array; // docs.length * DIM, L2-normalised rows
  idf: Map<string, number>;
  postings: Map<string, number[]>; // token -> doc indices (lexical terms only)
  data: CodeIndexData;
  sources: SourceMap;
}

export function buildEmbeddings(data: CodeIndexData, sources: SourceMap): EmbeddingsIndex {
  const docs: string[] = [];
  for (const s of Object.values(data.symbols)) if (!data.files[s.file]?.generated && data.files[s.file]?.role !== "test") docs.push(`sym:${s.id}`);
  for (const f of Object.values(data.files)) if (!f.generated) docs.push(`file:${f.path}`);
  for (const feat of Object.keys(data.features)) docs.push(`feat:${feat}`);
  for (const t of data.testCases) docs.push(`test:${t.file} :: ${t.name}`);

  const df: Record<string, number> = {};
  const docLengths: number[] = [];
  const postings = new Map<string, number[]>();
  const rawVecs: Float32Array[] = [];
  const docTokens: Map<string, number>[] = [];

  docs.forEach((id, di) => {
    const toks = docText(id, data, sources);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t.token, (tf.get(t.token) ?? 0) + t.weight);
    docTokens.push(tf);
    let len = 0;
    for (const [tok, w] of tf) {
      const c0 = tok.charCodeAt(0);
      if (tok.charCodeAt(1) === 58 && (c0 === 119 || c0 === 98 || c0 === 115)) { // w: b: s:
        len += w; // BM25 length norm over the same w:/s:/b: term space BM25 scores
        const p = postings.get(tok) ?? [];
        p.push(di); postings.set(tok, p);
      }
      df[tok] = (df[tok] ?? 0) + 1;
    }
    docLengths.push(len);
    rawVecs.push(new Float32Array(DIM));
  });

  const N = docs.length;
  const idf = new Map<string, number>();
  for (const [tok, n] of Object.entries(df)) idf.set(tok, Math.log(1 + (N - n + 0.5) / (n + 0.5)));

  const vectors = new Float32Array(N * DIM);
  const rowOf = new Map<string, number>();
  docs.forEach((id, di) => {
    rowOf.set(id, di);
    const v = rawVecs[di];
    for (const [tok, w] of docTokens[di]) {
      const h = hash32(tok);
      const bucket = h & (DIM - 1);
      const sign = (h & 0x100) ? 1 : -1;
      const wtf = 1 + Math.log(Math.max(1, w));
      v[bucket] += sign * wtf * (idf.get(tok) ?? 1);
    }
    l2(v);
  });

  // 1-hop call-graph smoothing so helpers cluster with their callers/callees.
  docs.forEach((id, di) => {
    const out = vectors.subarray(di * DIM, (di + 1) * DIM);
    out.set(rawVecs[di]);
    if (!id.startsWith("sym:")) return;
    const s = data.symbols[id.slice(4)];
    const neighbors = [...s.calls, ...s.callers].map((c) => rowOf.get(`sym:${c}`)).filter((x): x is number => x !== undefined).slice(0, 12);
    if (!neighbors.length) return;
    // Neighbor-major accumulation: per-dimension additions happen in the
    // same order as the dimension-major form, so floats are identical,
    // but the inner loop is a straight typed-array sweep (Packet G).
    const acc = new Float64Array(DIM);
    for (const ni of neighbors) {
      const nv = rawVecs[ni];
      for (let d = 0; d < DIM; d++) acc[d] += nv[d];
    }
    const own = rawVecs[di];
    const n = neighbors.length;
    for (let d = 0; d < DIM; d++) out[d] = 0.84 * own[d] + 0.16 * (acc[d] / n);
    l2(out);
  });

  const avgDocLength = docLengths.reduce((a, b) => a + b, 0) / Math.max(1, N);
  return {
    meta: { dim: DIM, scale: QUANT_SCALE, docs, df, docLengths, avgDocLength, totalDocs: N },
    vectors, idf, postings, data, sources,
  };
}

export function quantizeVectors(vectors: Float32Array): Uint8Array {
  const out = new Int8Array(vectors.length);
  for (let i = 0; i < vectors.length; i++) out[i] = Math.max(-127, Math.min(127, Math.round(vectors[i] * QUANT_SCALE)));
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function dequantizeVectors(buf: Uint8Array): Float32Array {
  const i8 = new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Float32Array(i8.length);
  const row = new Float32Array(DIM);
  for (let i = 0; i < i8.length; i += DIM) {
    for (let d = 0; d < DIM; d++) row[d] = i8[i + d] / QUANT_SCALE;
    l2(row);
    out.set(row, i);
  }
  return out;
}

function queryVector(tokens: WeightedToken[], idf: Map<string, number>): { vec: Float32Array; tf: Map<string, number> } {
  const tf = new Map<string, number>();
  for (const t of tokens) tf.set(t.token, (tf.get(t.token) ?? 0) + t.weight);
  const vec = new Float32Array(DIM);
  for (const [tok, w] of tf) {
    const h = hash32(tok);
    vec[h & (DIM - 1)] += ((h & 0x100) ? 1 : -1) * w * (idf.get(tok) ?? Math.log(1 + idf.size));
  }
  return { vec: l2(vec), tf };
}

export function hitFromDoc(docId: string, data: CodeIndexData, score: number, cosine: number, bm25: number, query: string): QueryHit | null {
  const q = query.toLowerCase();
  if (docId.startsWith("sym:")) {
    const s: SymbolRecord = data.symbols[docId.slice(4)];
    return {
      id: s.id, kind: "symbol", title: `${s.name} (${s.kind})`, file: s.file, startLine: s.startLine, endLine: s.endLine,
      bytes: s.bytes, score, cosine, bm25, features: s.features,
      why: s.doc ? s.doc.slice(0, 140) : s.signature,
    };
  }
  if (docId.startsWith("file:")) {
    const f = data.files[docId.slice(5)];
    return {
      id: f.path, kind: "file", title: f.path, file: f.path, startLine: 1, endLine: f.lines, bytes: f.bytes,
      score, cosine, bm25, features: f.features, why: f.summary || `${f.functions.length} functions · ${f.role}`,
    };
  }
  if (docId.startsWith("feat:")) {
    const ft = data.features[docId.slice(5)];
    void q;
    return {
      id: ft.id, kind: "feature", title: `${ft.title} [${ft.id}]`, file: ft.files[0]?.path ?? "", startLine: 1, endLine: 1,
      bytes: ft.summary.length + ft.symbols.length * 40, score, cosine, bm25, features: [ft.id], why: ft.summary,
    };
  }
  const key = docId.slice(5);
  const tc = data.testCases.find((t) => `${t.file} :: ${t.name}` === key);
  if (!tc) return null;
  const sym = data.symbols[tc.symbolId];
  return {
    id: key, kind: "test", title: tc.name, file: tc.file, startLine: tc.line, endLine: sym?.endLine ?? tc.line,
    bytes: sym?.bytes ?? 300, score, cosine, bm25, features: tc.features, why: `test in ${tc.file}`,
  };
}

export function hybridSearch(
  idx: EmbeddingsIndex,
  query: string,
  opts: { k?: number; kinds?: Array<QueryHit["kind"]>; source?: boolean; maxBytes?: number } = {},
): QueryHit[] {
  const k = opts.k ?? 8;
  const maxBytes = opts.maxBytes ?? 4096;
  const tokens = lexicalTokens(query);
  if (/^\w+\/[\w./-]+#/.test(query.trim()) && idx.data.symbols[query.trim()]) {
    const h = hitFromDoc(`sym:${query.trim()}`, idx.data, 1, 1, 1, query)!;
    return attachSource([h], idx, maxBytes, true);
  }
  const { vec: qv, tf: qtf } = queryVector(tokens, idx.idf);
  const { docs, totalDocs: N, docLengths, avgDocLength } = idx.meta;

  // BM25 over lexical postings (+ subword c: matches via postings of full words when exact missing).
  const bm = new Float32Array(N);
  const k1 = 1.5, b = 0.75;
  for (const [tok, qwt] of qtf) {
    if (!/^[wbs]:/.test(tok)) continue;
    const plist = idx.postings.get(tok);
    if (!plist) continue;
    const idf = idx.idf.get(tok) ?? 0;
    for (const di of plist) {
      const f = docTermFreq(idx, di, tok);
      const dl = docLengths[di] || 1;
      bm[di] += qwt * idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / (avgDocLength || 1))));
    }
  }
  let maxBm = 0;
  for (let i = 0; i < N; i++) if (bm[i] > maxBm) maxBm = bm[i];
  maxBm ||= 1;

  const qWords = new Set(splitIdentifiers(query));
  const qStems = new Set([...qWords].map(stemWord));
  const hasTestIntent = /\b(test|tests|testing|spec|coverage|regression)\b/i.test(query);
  const wantsImpl = /\b(how|where|why|handle|handles|handled|handler|handlers|endpoint|run|runs|promote|pick|picks|fetch|execute|implement|guard|check|sync)\b/i.test(query);
  const hasIndexIntent = /\b(code index|code_index|embedding|bm25|tarjan|unusedimports|split-plan|split history)\b/i.test(query);

  // Feature-hub propagation: whichever feature best matches the query lends a small prior
  // to its member symbols/files, so exact domain handlers beat incidental word overlap elsewhere.
  const featWeights = new Map<string, number>();
  let bestFeatCos = 0;
  let bestFeat = "";
  docs.forEach((docId, di) => {
    if (!docId.startsWith("feat:")) return;
    let cos = 0;
    const off = di * DIM;
    for (let d = 0; d < DIM; d++) cos += qv[d] * idx.vectors[off + d];
    const fid = docId.slice(5);
    if (cos > bestFeatCos) { bestFeatCos = cos; bestFeat = fid; }
    if (cos >= 0.22) featWeights.set(fid, cos);
  });
  if (bestFeatCos >= 0.20) featWeights.set(bestFeat, Math.max(bestFeatCos, 0.25));

  const scored: QueryHit[] = [];
  for (let di = 0; di < N; di++) {
    let cos = 0;
    const off = di * DIM;
    for (let d = 0; d < DIM; d++) cos += qv[d] * idx.vectors[off + d];
    const bmNorm = bm[di] / maxBm;
    if (cos < 0.04 && bm[di] <= 0) continue;
    const hit = hitFromDoc(docs[di], idx.data, 0, cos, bmNorm, query);
    if (!hit) continue;
    if (opts.kinds?.length && !opts.kinds.includes(hit.kind)) continue;
    const titleWords = new Set(splitIdentifiers(`${hit.id} ${hit.title}`));
    const matched = new Set<string>();
    for (const w of titleWords) {
      if (qWords.has(w)) matched.add(w);
      else if (qStems.has(stemWord(w))) matched.add(stemWord(w));
    }
    const exactBoost = Math.min(1, matched.size * 0.22) + (hit.id.toLowerCase() === query.trim().toLowerCase() ? 1 : 0);
    let prior = 0;
    if (hit.kind === "test" && !hasTestIntent) prior -= 0.08;
    if (hit.kind === "test" && hasTestIntent) prior += 0.06;
    if (hit.kind === "symbol") {
      const sym = idx.data.symbols[hit.id];
      if (wantsImpl && sym) {
        if (sym.kind === "interface" || sym.kind === "type" || sym.kind === "const" || sym.kind === "enum") prior -= 0.09;
        if (sym.kind === "function" || sym.kind === "route" || sym.kind === "method" || sym.kind === "arrow") prior += 0.04;
      }
      // Structural route match: e.g. query mentions "mcp" and the symbol owns POST /mcp.
      if (sym?.routes.length) {
        const segs = new Set(sym.routes.flatMap((r) => splitIdentifiers(r.slice(r.indexOf(" ") + 1))));
        let routeHits = 0;
        for (const w of segs) if (qWords.has(w) || qStems.has(stemWord(w))) routeHits++;
        if (routeHits > 0) prior += Math.min(0.09, 0.06 * routeHits);
      }
    }
    if (hit.kind !== "feature") {
      let hub = 0;
      hit.features.forEach((fid, i) => {
        if (fid !== "code-index" || hasIndexIntent) hub = Math.max(hub, (featWeights.get(fid) ?? 0) / (1 + i));
      });
      if (hub > 0) prior += 0.12 * hub;
    }
    if (!hasIndexIntent && idx.data.files[hit.file]?.role === "index-tool") prior -= 0.07;
    hit.score = 0.55 * Math.max(0, cos) + 0.35 * bmNorm + 0.10 * exactBoost + prior;
    scored.push(hit);
  }
  scored.sort((a, b) => b.score - a.score);

  // Maximal marginal relevance over top 60 to avoid returning 8 near-identical chunks.
  const pool = scored.slice(0, 60);
  const picked: QueryHit[] = [];
  const pickedDi: number[] = [];
  const sim = (a: number, b: number) => {
    let s = 0;
    for (let d = 0; d < DIM; d++) s += idx.vectors[a * DIM + d] * idx.vectors[b * DIM + d];
    return s;
  };
  const topScore = Math.max(1e-6, pool[0]?.score ?? 1);
  const diOf = new Map(docs.map((id, i) => [id, i] as const));
  while (picked.length < Math.min(pool.length, k * 2)) {
    let best = -1, bestVal = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      if (picked.includes(pool[i])) continue;
      const di = diOf.get(docIdOf(pool[i])) ?? 0;
      let maxSim = 0;
      for (const pj of pickedDi) maxSim = Math.max(maxSim, sim(di, pj));
      const val = 0.78 * (pool[i].score / topScore) - 0.22 * maxSim;
      if (val > bestVal) { bestVal = val; best = i; }
    }
    if (best < 0) break;
    picked.push(pool[best]);
    pickedDi.push(diOf.get(docIdOf(pool[best])) ?? 0);
  }
  return attachSource(picked.slice(0, k), idx, maxBytes, Boolean(opts.source));
}

// Recompute lexical term weight from the cached postings length indirectly via docTokens reconstruction on demand.
const tfCache = new WeakMap<EmbeddingsIndex, Map<string, number>[]>();
function docTermFreq(idx: EmbeddingsIndex, di: number, tok: string): number {
  let cache = tfCache.get(idx);
  if (!cache) {
    cache = idx.meta.docs.map((id) => {
      const m = new Map<string, number>();
      for (const t of docText(id, idx.data, idx.sources)) m.set(t.token, (m.get(t.token) ?? 0) + t.weight);
      return m;
    });
    tfCache.set(idx, cache);
  }
  return cache[di].get(tok) ?? 0;
}

function docIdOf(hit: QueryHit): string {
  return hit.kind === "symbol" ? `sym:${hit.id}` : hit.kind === "file" ? `file:${hit.id}` : hit.kind === "feature" ? `feat:${hit.id}` : `test:${hit.id}`;
}

function attachSource(hits: QueryHit[], idx: EmbeddingsIndex, maxBytes: number, withSource: boolean): QueryHit[] {
  if (!withSource) return hits;
  let used = 0;
  const out: QueryHit[] = [];
  for (const h of hits) {
    const headerBytes = Math.min(600, h.why.length + h.id.length + 120);
    if (used + headerBytes > maxBytes && out.length > 0) continue;
    used += headerBytes;
    if (h.kind === "symbol" || h.kind === "test") {
      const sym = h.kind === "symbol" ? idx.data.symbols[h.id] : idx.data.symbols[idx.data.testCases.find((t) => `${t.file} :: ${t.name}` === h.id)?.symbolId ?? ""];
      const buf = sym ? idx.sources.get(sym.file) : undefined;
      const room = Math.max(0, maxBytes - used - 64);
      if (buf && sym && room > 120) {
        const clipped = sliceUtf8(buf, sym.startByte, sym.endByte, room);
        h.source = clipped + (sym.bytes > room ? "\n// … [truncated to byte budget; read file:line for rest]" : "");
        used += new TextEncoder().encode(clipped).length;
      }
    }
    out.push(h);
  }
  return out;
}
