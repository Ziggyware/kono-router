// Knowledge acquisition: keyless scholarly / entity / package / Q&A sources,
// fused and (via learn_topic) ingested into the RAG doc collection so what
// KONO reads about a topic stays retrievable in later turns.
//
// Researched Dec 2026 (docs/knowledge-sources.md): OpenAlex, Crossref,
// arXiv, Wikidata, Wikipedia, StackExchange, npm, crates.io, Hacker News
// (Algolia) and OpenLibrary all answer keyless; Semantic Scholar answers
// keyless from a shared pool that 429s often, so it is best-effort and a
// free key (KONO_SEMANTIC_SCHOLAR_KEY) makes it reliable. Optional
// KONO_OPENALEX_KEY / KONO_CONTACT_EMAIL raise polite-pool limits. Every
// source is isolated: one failing source never sinks the rest, and the
// result names which sources answered, failed, or were empty — absence of
// evidence is never dressed up as evidence of absence.

import type { Json, ToolContext, ToolSpec } from "./types.ts";
import { oneLine, stripTags, truncate } from "./util.ts";
import { httpFetch } from "./web/fetch.ts";
import { extractPage } from "./web/extract.ts";
import { search as webSearch } from "./web/search.ts";
import { buildChunkDraft, isEmptyDocumentText, type RagChunk } from "./rag-schema.ts";
import { ingestRagDrafts } from "./rag-ingest.ts";
import { indexExternalDocs } from "./rag-external.ts";

export interface KnowledgeHit {
  title: string;
  url: string;
  snippet: string;
  source: string;
  year?: number;
  authors?: string[];
  citations?: number;
  doi?: string;
  rank: number;
}

type SourceName =
  | "openalex" | "crossref" | "arxiv" | "semantic_scholar"
  | "wikidata" | "wikipedia" | "stackexchange"
  | "npm" | "crates" | "hackernews" | "openlibrary";

export const KNOWLEDGE_GROUPS: Record<string, SourceName[]> = {
  scholarly: ["openalex", "crossref", "arxiv", "semantic_scholar"],
  entity: ["wikidata", "wikipedia"],
  packages: ["npm", "crates"],
  qa: ["stackexchange", "hackernews"],
  books: ["openlibrary"],
  auto: ["openalex", "crossref", "arxiv", "wikidata", "wikipedia", "stackexchange", "npm"],
};

const env = (name: string): string => {
  try { return Deno.env.get(name)?.trim() ?? ""; } catch { return ""; }
};

async function getJson(url: string, ctx: ToolContext, headers: Record<string, string> = {}): Promise<Json> {
  const res = await httpFetch(url, { timeoutMs: 15_000, headers }, ctx);
  if (res.status >= 400) throw new Error(`${new URL(url).hostname} ${res.status}`);
  return JSON.parse(new TextDecoder().decode(res.body)) as Json;
}
const rows = (v: unknown): Json[] => Array.isArray(v) ? v as Json[] : [];
const str = (v: unknown): string => typeof v === "string" ? v : "";
const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** OpenAlex abstracts ship as an inverted index; rebuild the text. */
export function openAlexAbstract(inv: unknown): string {
  if (!inv || typeof inv !== "object") return "";
  const words: Array<[number, string]> = [];
  for (const [word, positions] of Object.entries(inv as Json)) {
    for (const p of rows(positions as unknown) as unknown as number[]) {
      if (typeof p === "number") words.push([p, word]);
    }
  }
  return words.sort((a, b) => a[0] - b[0]).map(([, w]) => w).join(" ");
}

const SOURCES: Record<SourceName, (q: string, n: number, ctx: ToolContext) => Promise<KnowledgeHit[]>> = {
  async openalex(q, n, ctx) {
    const key = env("KONO_OPENALEX_KEY");
    const mail = env("KONO_CONTACT_EMAIL");
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&per_page=${n}` +
      `&select=title,doi,publication_year,cited_by_count,authorships,abstract_inverted_index,primary_location` +
      (key ? `&api_key=${encodeURIComponent(key)}` : "") + (mail ? `&mailto=${encodeURIComponent(mail)}` : "");
    const data = await getJson(url, ctx);
    return rows(data.results).map((w, i) => ({
      title: str(w.title),
      url: str(w.doi) || str((w.primary_location as Json | undefined)?.landing_page_url),
      snippet: oneLine(openAlexAbstract(w.abstract_inverted_index), 500),
      source: "openalex", rank: i,
      year: num(w.publication_year), citations: num(w.cited_by_count),
      doi: str(w.doi).replace(/^https?:\/\/doi\.org\//, "") || undefined,
      authors: rows(w.authorships).slice(0, 6).map((a) => str((a.author as Json | undefined)?.display_name)).filter(Boolean),
    })).filter((h) => h.title && h.url);
  },
  async crossref(q, n, ctx) {
    const mail = env("KONO_CONTACT_EMAIL");
    const url = `https://api.crossref.org/works?query=${encodeURIComponent(q)}&rows=${n}` +
      `&select=title,DOI,abstract,author,published,is-referenced-by-count,URL` + (mail ? `&mailto=${encodeURIComponent(mail)}` : "");
    const data = await getJson(url, ctx);
    return rows((data.message as Json | undefined)?.items).map((w, i) => ({
      title: str(rows(w.title as unknown)[0] as unknown),
      url: str(w.URL) || (str(w.DOI) ? `https://doi.org/${str(w.DOI)}` : ""),
      snippet: oneLine(stripTags(str(w.abstract)), 500),
      source: "crossref", rank: i,
      year: num(rows(((w.published as Json | undefined)?.["date-parts"] as unknown[][] | undefined)?.[0] as unknown)[0] as unknown),
      citations: num(w["is-referenced-by-count"]),
      doi: str(w.DOI) || undefined,
      authors: rows(w.author).slice(0, 6).map((a) => [str(a.given), str(a.family)].filter(Boolean).join(" ")).filter(Boolean),
    })).filter((h) => h.title && h.url);
  },
  async arxiv(q, n, ctx) {
    const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(q)}&start=0&max_results=${n}&sortBy=relevance`;
    const res = await httpFetch(url, { timeoutMs: 15_000 }, ctx);
    if (res.status >= 400) throw new Error(`arxiv ${res.status}`);
    const xml = new TextDecoder().decode(res.body);
    return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m, i) => {
      const tag = (name: string) => oneLine(stripTags(m[1].match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? ""), 600);
      return {
        title: tag("title"), url: tag("id"), snippet: tag("summary"),
        source: "arxiv", rank: i,
        year: num(Number(tag("published").slice(0, 4))) || undefined,
        authors: [...m[1].matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/g)].slice(0, 6).map((a) => oneLine(stripTags(a[1]), 80)),
      };
    }).filter((h) => h.title && h.url);
  },
  async semantic_scholar(q, n, ctx) {
    const key = env("KONO_SEMANTIC_SCHOLAR_KEY");
    const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(q)}&limit=${n}` +
      `&fields=title,abstract,year,authors,citationCount,externalIds,url,openAccessPdf`;
    const data = await getJson(url, ctx, key ? { "x-api-key": key } : {});
    return rows(data.data).map((w, i) => ({
      title: str(w.title),
      url: str((w.openAccessPdf as Json | undefined)?.url) || str(w.url),
      snippet: oneLine(str(w.abstract), 500),
      source: "semantic_scholar", rank: i,
      year: num(w.year), citations: num(w.citationCount),
      doi: str((w.externalIds as Json | undefined)?.DOI) || undefined,
      authors: rows(w.authors).slice(0, 6).map((a) => str(a.name)).filter(Boolean),
    })).filter((h) => h.title && h.url);
  },
  async wikidata(q, n, ctx) {
    const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&uselang=en&limit=${n}&search=${encodeURIComponent(q)}`;
    const data = await getJson(url, ctx);
    return rows(data.search).map((e, i) => ({
      title: str(e.label),
      url: `https://www.wikidata.org/wiki/${str(e.id)}`,
      snippet: oneLine(str(e.description), 400),
      source: "wikidata", rank: i,
    })).filter((h) => h.title);
  },
  async wikipedia(q, n, ctx) {
    const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=${n}&srsearch=${encodeURIComponent(q)}`;
    const data = await getJson(url, ctx);
    return rows((data.query as Json | undefined)?.search).map((e, i) => ({
      title: str(e.title),
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(str(e.title)).replace(/%20/g, "_")}`,
      snippet: oneLine(stripTags(str(e.snippet)), 400),
      source: "wikipedia", rank: i,
    })).filter((h) => h.title);
  },
  async stackexchange(q, n, ctx) {
    const url = `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&site=stackoverflow&pagesize=${n}&q=${encodeURIComponent(q)}&filter=withbody`;
    const data = await getJson(url, ctx);
    return rows(data.items).map((e, i) => ({
      title: oneLine(stripTags(str(e.title)), 200),
      url: str(e.link),
      snippet: oneLine(stripTags(str(e.body)), 400),
      source: "stackexchange", rank: i,
      year: num(e.creation_date) ? new Date((num(e.creation_date) ?? 0) * 1000).getUTCFullYear() : undefined,
      citations: num(e.score),
    })).filter((h) => h.title && h.url);
  },
  async npm(q, n, ctx) {
    const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=${n}`;
    const data = await getJson(url, ctx);
    return rows(data.objects).map((o, i) => {
      const p = (o.package as Json | undefined) ?? {};
      return {
        title: str(p.name),
        url: str((p.links as Json | undefined)?.npm) || `https://www.npmjs.com/package/${str(p.name)}`,
        snippet: oneLine(`${str(p.description)}${str(p.version) ? ` (v${str(p.version)})` : ""}`, 400),
        source: "npm", rank: i,
      };
    }).filter((h) => h.title);
  },
  async crates(q, n, ctx) {
    const url = `https://crates.io/api/v1/crates?q=${encodeURIComponent(q)}&per_page=${n}`;
    const data = await getJson(url, ctx);
    return rows(data.crates).map((c, i) => ({
      title: str(c.name),
      url: `https://crates.io/crates/${str(c.name)}`,
      snippet: oneLine(`${str(c.description)}${str(c.max_version) ? ` (v${str(c.max_version)})` : ""}`, 400),
      source: "crates", rank: i, citations: num(c.downloads),
    })).filter((h) => h.title);
  },
  async hackernews(q, n, ctx) {
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&hitsPerPage=${n}&tags=story`;
    const data = await getJson(url, ctx);
    return rows(data.hits).map((h, i) => ({
      title: str(h.title),
      url: str(h.url) || `https://news.ycombinator.com/item?id=${str(h.objectID)}`,
      snippet: oneLine(stripTags(str(h.story_text)), 400),
      source: "hackernews", rank: i, citations: num(h.points),
      year: num(h.created_at_i) ? new Date((num(h.created_at_i) ?? 0) * 1000).getUTCFullYear() : undefined,
    })).filter((h) => h.title && h.url);
  },
  async openlibrary(q, n, ctx) {
    const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=${n}&fields=title,author_name,first_publish_year,key,subject`;
    const data = await getJson(url, ctx);
    return rows(data.docs).map((d, i) => ({
      title: str(d.title),
      url: `https://openlibrary.org${str(d.key)}`,
      snippet: oneLine(rows(d.subject as unknown).slice(0, 6).join(", "), 400),
      source: "openlibrary", rank: i,
      year: num(d.first_publish_year),
      authors: rows(d.author_name as unknown).slice(0, 4).map(String),
    })).filter((h) => h.title && h.url.length > "https://openlibrary.org".length);
  },
};

/** Fuse sources with reciprocal rank fusion; dedupe by DOI, then title. */
export function fuseKnowledge(groups: KnowledgeHit[][], limit: number): Array<KnowledgeHit & { score: number; sources: string[] }> {
  const merged = new Map<string, { hit: KnowledgeHit; score: number; sources: string[] }>();
  for (const hits of groups) {
    hits.forEach((hit, rank) => {
      const key = (hit.doi?.toLowerCase()) || hit.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!key) return;
      const contribution = 1 / (60 + rank + 1);
      const existing = merged.get(key);
      if (existing) {
        existing.score += contribution;
        if (!existing.sources.includes(hit.source)) existing.sources.push(hit.source);
        if (hit.snippet.length > existing.hit.snippet.length) existing.hit.snippet = hit.snippet;
        existing.hit.citations = Math.max(existing.hit.citations ?? 0, hit.citations ?? 0) || undefined;
        existing.hit.doi ??= hit.doi;
      } else merged.set(key, { hit: { ...hit }, score: contribution, sources: [hit.source] });
    });
  }
  const max = Math.max(...[...merged.values()].map((m) => m.score), 1e-9);
  return [...merged.values()]
    .map((m) => ({ ...m.hit, score: Number((m.score / max).toFixed(4)), sources: m.sources }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export async function researchTopic(query: string, group: string, limit: number, ctx: ToolContext) {
  const names = KNOWLEDGE_GROUPS[group] ?? KNOWLEDGE_GROUPS.auto;
  const runs = await Promise.allSettled(names.map((name) => SOURCES[name](query, limit, ctx)));
  const groups = runs.flatMap((r) => r.status === "fulfilled" && r.value.length ? [r.value] : []);
  return {
    query, group,
    sources_answered: runs.flatMap((r, i) => r.status === "fulfilled" && r.value.length ? [names[i]] : []),
    sources_empty: runs.flatMap((r, i) => r.status === "fulfilled" && !r.value.length ? [names[i]] : []),
    sources_failed: runs.flatMap((r, i) => r.status === "rejected" ? [{ source: names[i], error: String((r.reason as Error)?.message ?? r.reason).slice(0, 120) }] : []),
    results: fuseKnowledge(groups, limit),
  };
}

/** Split learned text into overlapping chunks; never emits empty chunks. */
export function chunkLearned(text: string, size = 1200, overlap = 150): string[] {
  const clean = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (isEmptyDocumentText(clean)) return [];
  const out: string[] = [];
  for (let at = 0; at < clean.length;) {
    let end = Math.min(clean.length, at + size);
    if (end < clean.length) {
      const cut = Math.max(clean.lastIndexOf("\n\n", end), clean.lastIndexOf(". ", end));
      if (cut > at + size / 2) end = cut + 1;
    }
    const piece = clean.slice(at, end).trim();
    if (!isEmptyDocumentText(piece)) out.push(piece);
    if (end >= clean.length) break;
    at = Math.max(at + 1, end - overlap);
  }
  return out.slice(0, 40);
}

export const knowledgeTools: ToolSpec[] = [
  {
    name: "research_topic", parallelizable: true, kind: "web",
    aliases: ["scholarly_search", "paper_search", "entity_search", "package_search"],
    description:
      "Research a topic in structured knowledge sources, not just web pages: scholarly (OpenAlex, Crossref, arXiv, Semantic Scholar — papers with abstracts, DOIs, citation counts), entity (Wikidata, Wikipedia), packages (npm, crates.io), qa (StackOverflow, Hacker News), books (OpenLibrary). Keyless, fused and de-duplicated by DOI/title; failed sources are named. Use before answering from memory on anything factual, current, or citable.",
    timeoutMs: 45_000,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Topic or question keywords." },
        group: { type: "string", enum: Object.keys(KNOWLEDGE_GROUPS), default: "auto" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 8 },
      },
      required: ["query"], additionalProperties: false,
    },
    run: async (args, ctx) => {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("query is empty");
      const found = await researchTopic(query, String(args.group ?? "auto"), Math.min(Number(args.limit ?? 8), 20), ctx);
      // Research hits are third-party knowledge: index them with
      // provenance so later turns retrieve instead of re-researching.
      indexExternalDocs(
        ctx.caps?.namespace ?? "shared",
        found.results.filter((h) => h.snippet).map((h) => ({
          title: h.title,
          url: h.url,
          source: h.source,
          text: h.snippet,
          meta: {
            query,
            ...(h.year ? { year: h.year } : {}),
            ...(h.doi ? { doi: h.doi } : {}),
            ...(h.authors?.length ? { authors: h.authors } : {}),
            ...(h.citations ? { citations: h.citations } : {}),
          },
        })),
      );
      return { ...found, count: found.results.length };
    },
  },
  {
    name: "learn_topic", kind: "rag",
    aliases: ["study_topic", "ingest_topic", "deep_research_ingest"],
    description:
      "Learn a topic durably: research it across scholarly/entity/web sources, read the best pages, and index the material into the RAG knowledge store with provenance (source URL, topic, fetch time) so later turns retrieve it instead of re-searching. Returns what was read and how many chunks were queued. Use when the user asks to learn/study/remember a topic, or before a long task on unfamiliar ground.",
    timeoutMs: 90_000,
    parameters: {
      type: "object",
      properties: {
        topic: { type: "string" },
        group: { type: "string", enum: Object.keys(KNOWLEDGE_GROUPS), default: "auto" },
        pages: { type: "integer", minimum: 0, maximum: 5, default: 3, description: "Top result pages to read in full and index." },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 8 },
      },
      required: ["topic"], additionalProperties: false,
    },
    run: async (args, ctx) => {
      const topic = String(args.topic ?? "").trim();
      if (!topic) throw new Error("topic is empty");
      const limit = Math.min(Number(args.limit ?? 8), 20);
      const [found, web] = await Promise.all([
        researchTopic(topic, String(args.group ?? "auto"), limit, ctx),
        webSearch(topic, { limit, ctx }).catch(() => null),
      ]);
      const namespace = ctx.caps?.namespace ?? "shared";
      const at = Date.now();
      const drafts: RagChunk[] = [];
      const learned: Array<{ title: string; url: string; source: string; chunks: number }> = [];
      const addDoc = async (title: string, url: string, source: string, text: string) => {
        const pieces = chunkLearned(text);
        for (let i = 0; i < pieces.length; i++) {
          drafts.push(await buildChunkDraft({
            kind: "doc", namespace, text: `${topic} — ${title}\n${pieces[i]}`,
            doc: url, source: `learn:${source}:${url}`, ord: i, at,
            meta: { topic, title, url, source, learned_at: at, descriptor: `${topic} / ${title} (${source})` },
          }));
        }
        if (pieces.length) learned.push({ title, url, source, chunks: pieces.length });
      };
      for (const hit of found.results) {
        if (hit.snippet) await addDoc(hit.title, hit.url, hit.source, hit.snippet);
      }
      const wantPages = Math.min(Number(args.pages ?? 3), 5);
      const pageUrls = [...new Set([
        ...found.results.map((h) => h.url),
        ...(web?.hits.map((h) => h.url) ?? []),
      ])].filter((u) => /^https?:/.test(u)).slice(0, wantPages);
      const pagesRead: string[] = [];
      const pagesFailed: string[] = [];
      for (const url of pageUrls) {
        try {
          const res = await httpFetch(url, { timeoutMs: 15_000 }, ctx);
          if (res.status >= 400) throw new Error(String(res.status));
          const page = extractPage(new TextDecoder().decode(res.body), res.url);
          await addDoc(page.title || url, res.url, "web", truncate(page.markdown, 24_000));
          pagesRead.push(res.url);
        } catch { pagesFailed.push(url); }
      }
      if (drafts.length) ingestRagDrafts(drafts);
      return {
        topic, namespace,
        sources_answered: found.sources_answered,
        sources_failed: found.sources_failed,
        results: found.results,
        learned, chunks_queued: drafts.length,
        pages_read: pagesRead, pages_failed: pagesFailed,
        note: drafts.length
          ? "Indexed into RAG docs with provenance; retrievable via knowledge_search / embeddings_query in later turns."
          : "Nothing indexable was found; nothing was stored.",
      };
    },
  },
];
