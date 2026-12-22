import { operationalNumber } from "../../engine/operational-settings.ts";
import { cacheGet, cachePut, store } from "../store.ts";
import type { Json, ToolContext, ToolSpec } from "../types.ts";
import { bytesToBase64, truncate } from "../util.ts";
import { privateAddress } from "./ssrf.ts";
import { httpFetch } from "./fetch.ts";
import { extractPage } from "./extract.ts";
import { engineCooldowns, search } from "./search.ts";
import type { Hit } from "./search.ts";
import { indexExternalDocs, type ExternalDoc } from "../rag-external.ts";

// --- tools ------------------------------------------------------------------

const cacheStore = (ctx: ToolContext) => store(ctx.caps);

export const webTools: ToolSpec[] = [
  {
    name: "web_search", parallelizable: true,
    kind: "web",
    aliases: ["search_web", "google", "search", "browse_search"],
    description:
      "Search the live web without an API key. Queries several engines in parallel (DuckDuckGo, Wikipedia, Mojeek), fuses their rankings with reciprocal rank fusion and de-duplicates by canonical URL. Set fetch_pages>0 to also read the top results, so one call can return real page text instead of teaser snippets.",
    timeoutMs: 30_000,
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query. Plain keywords beat full sentences.",
        },
        // No declared `default` on purpose: the repair pass fills declared
        // defaults before run() executes, which would make the Deep-research
        // default (12) unreachable. The description documents the effective
        // defaults; the tool applies them.
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Results after fusion. Defaults to 8, or 12 under Deep research." },
        engine: {
          type: "string",
          enum: [
            "auto",
            "duckduckgo",
            "duckduckgo-lite",
            "mojeek",
            "bing",
            "wikipedia",
          ],
          default: "auto",
        },
        diversify: {
          type: "boolean",
          default: false,
          description: "Prefer results from distinct hostnames before repeating a host. This does not establish source independence.",
        },
        // `default` intentionally omitted — see limit above.
        fetch_pages: {
          type: "integer",
          minimum: 0,
          maximum: 3,
          description:
            "Fetch and read the top N results (adds latency but removes a round trip). Defaults to 0, or 2 under Deep research.",
        },
        // `default` intentionally omitted — see limit above.
        max_chars: {
          type: "integer",
          minimum: 200,
          maximum: 8000,
          description: "Per-page passage budget when fetch_pages > 0. Defaults to 1500, or 2500 under Deep research.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("query is empty");
      // Deep research (Settings → Research, or kono_research_quality=deep on
      // the turn): when the model omits them, return more results and read
      // the best pages instead of trusting snippets. Explicit args always win.
      const deep = (ctx.locals as Json | undefined)?.research_quality === "deep";
      const limit = Math.max(1, Math.min(20, Number(args.limit ?? (deep ? 12 : 8)) || (deep ? 12 : 8)));
      const wantPages = args.fetch_pages === undefined
        ? (deep ? 2 : 0)
        : Math.max(0, Math.min(3, Number(args.fetch_pages) || 0));
      const maxChars = args.max_chars === undefined
        ? (deep ? 2500 : 1500)
        : Math.max(200, Math.min(8000, Number(args.max_chars) || (deep ? 2500 : 1500)));
      const cached = await cacheGet<{ hits: unknown[]; engines: string[]; engines_failed: string[]; engines_empty: string[] }>(
        cacheStore(ctx),
        [
          "search",
          query,
          String(args.engine ?? "auto"),
          String(limit),
          String(args.diversify === true),
        ],
        10 * 60_000,
        15 * 60_000,
      ).catch(() => null);
      const found = cached
        ? { hits: cached.hits as never[], engines: cached.engines, engines_failed: cached.engines_failed ?? [], engines_empty: cached.engines_empty ?? [] }
        : await search(query, {
          limit,
          engine: String(args.engine ?? "auto"),
          diversify: args.diversify === true,
          ctx,
        });
      let stale = false;
      if (!cached && found.hits.length === 0) {
        const old = await cacheGet<{ hits: unknown[]; engines: string[]; engines_failed: string[]; engines_empty: string[] }>(
          cacheStore(ctx),
          ["search", query, String(args.engine ?? "auto"), String(limit), String(args.diversify === true)],
          6 * 60 * 60_000,
        ).catch(() => null);
        if (old?.hits?.length) { Object.assign(found, old); stale = true; }
      }
      if (!cached && !stale && found.engines.length > 0 && found.engines_failed.length === 0) {
        await cachePut(
          cacheStore(ctx),
          [
            "search",
            query,
            String(args.engine ?? "auto"),
            String(limit),
            String(args.diversify === true),
          ],
          found,
          6 * 60 * 60_000, // retained for stale fallback; freshness window is the 10m read above
        ).catch(() => {});
      }

      const results =
        (found.hits as Array<Hit & { score: number; engines: string[] }>).map((
          h,
        ) => ({
          title: h.title,
          url: h.url,
          snippet: h.snippet,
          engines: h.engines,
          score: h.score,
        }));
      const pages: Json[] = [];
      // Third-party material read here is indexed with provenance so
      // later turns retrieve it instead of re-searching (rag-external).
      const external: ExternalDoc[] = results
        .filter((r) => r.snippet)
        .map((r) => ({
          title: r.title,
          url: r.url,
          source: "web-search",
          text: r.snippet,
          meta: { query },
        }));
      for (let i = 0; i < wantPages && i < found.hits.length; i++) {
        const hit = found.hits[i] as Hit;
        try {
          const res = await httpFetch(hit.url, { timeoutMs: operationalNumber("KONO_WEB_SEARCH_FETCH_MS") }, ctx);
          const page = extractPage(new TextDecoder().decode(res.body), res.url);
          pages.push({
            url: res.url,
            title: page.title || hit.title,
            passage: truncate(page.markdown, maxChars),
          });
          if (res.status < 400 && page.markdown) {
            external.push({
              title: page.title || hit.title,
              url: res.url,
              source: "web",
              text: page.markdown,
              meta: { query },
            });
          }
        } catch {
          pages.push({ url: hit.url, title: hit.title, error: "fetch failed" });
        }
      }
      indexExternalDocs(ctx.caps?.namespace ?? "shared", external);
      return {
        query,
        engines_answered: found.engines,
        engines_failed: found.engines_failed,
        engines_empty: found.engines_empty,
        diversified: args.diversify === true,
        cached: Boolean(cached),
        ...(stale ? { stale_cache: true } : {}),
        engines_skipped: (found as { engines_skipped?: string[] }).engines_skipped ?? [],
        engine_cooldowns_ms: engineCooldowns(),
        count: results.length,
        results,
        ...(pages.length ? { pages } : {}),
      };
    },
  },
  {
    name: "web_fetch", parallelizable: true,
    kind: "web",
    aliases: ["fetch_url", "read_url", "browse", "url_to_markdown", "scrape"],
    description:
      "Fetch a URL and return it as clean Markdown (or text/JSON/raw HTML): title, description, headings, main content and optionally links. Strips scripts, navigation and chrome, caps size and time, and refuses private/loopback addresses. Answers are cached so re-reading is nearly free.",
    timeoutMs: 30_000,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL." },
        format: {
          type: "string",
          enum: ["markdown", "text", "html", "json"],
          default: "markdown",
        },
        max_chars: {
          type: "integer",
          minimum: 200,
          maximum: 60_000,
          default: 12_000,
        },
        include_links: { type: "boolean", default: false },
        include_headings: { type: "boolean", default: false },
        cache_seconds: {
          type: "integer",
          minimum: 0,
          maximum: 86_400,
          default: 900,
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const url = String(args.url ?? "").trim();
      const format = String(args.format ?? "markdown");
      const maxChars = Math.min(Number(args.max_chars ?? 12_000), 60_000);
      const cacheMs = Math.min(Number(args.cache_seconds ?? 900), 86_400) *
        1000;
      const res = await httpFetch(url, { cacheMs, timeoutMs: operationalNumber("KONO_WEB_REQUEST_MS") }, ctx);
      const raw = new TextDecoder().decode(res.body);
      // Index the readable form of whatever was fetched (extracted
      // markdown for HTML, raw text/JSON otherwise), with provenance.
      if (res.status < 400) {
        const looksHtml = /html|xml/i.test(res.contentType) ||
          /^\s*<(?:!doctype|html)/i.test(raw);
        const page = looksHtml ? extractPage(raw, res.url) : null;
        indexExternalDocs(ctx.caps?.namespace ?? "shared", [{
          title: page?.title || res.url,
          url: res.url,
          source: "web",
          text: page ? page.markdown : raw,
          meta: {
            ...(page?.description ? { description: page.description } : {}),
            ...(page?.published ? { published: page.published } : {}),
          },
        }]);
      }
      const isJson = /json/i.test(res.contentType) ||
        (format === "json" && /^[\s]*[[{]/.test(raw));
      const isHtml = /html|xml/i.test(res.contentType) ||
        /^\s*<(?:!doctype|html)/i.test(raw);

      if (format === "html") {
        return {
          url: res.url,
          status: res.status,
          content_type: res.contentType,
          html: truncate(raw, maxChars),
          truncated: raw.length > maxChars,
          bytes: res.body.length,
          cached: res.cached,
          ms: res.ms,
        };
      }
      if (format === "json" || (isJson && format === "markdown")) {
        try {
          return {
            url: res.url,
            status: res.status,
            content_type: res.contentType,
            json: JSON.parse(raw),
            bytes: res.body.length,
            cached: res.cached,
            ms: res.ms,
          };
        } catch {
          if (format === "json") throw new Error("response is not valid JSON");
        }
      }
      if (isHtml) {
        const page = extractPage(raw, res.url);
        const bodyOut = format === "text" ? page.text : page.markdown;
        return {
          url: res.url,
          status: res.status,
          title: page.title,
          description: page.description,
          published: page.published || undefined,
          content_type: res.contentType,
          content: truncate(bodyOut, maxChars),
          chars: bodyOut.length,
          truncated: bodyOut.length > maxChars || res.truncated,
          ...(args.include_headings ? { headings: page.headings } : {}),
          ...(args.include_links ? { links: page.links.slice(0, 80) } : {}),
          cached: res.cached,
          ms: res.ms,
        };
      }
      return {
        url: res.url,
        status: res.status,
        content_type: res.contentType,
        content: truncate(raw, maxChars),
        chars: raw.length,
        truncated: raw.length > maxChars || res.truncated,
        cached: res.cached,
        ms: res.ms,
      };
    },
  },
  {
    name: "http_request",
    kind: "web",
    aliases: ["call_api", "http", "fetch_json", "api_request"],
    description:
      "Call any HTTP API: choose method, headers and a JSON or text body. Returns status, selected headers and the parsed JSON (or text) response. Same SSRF guard and size caps as web_fetch — use it for POSTs, webhooks and API endpoints that web_fetch cannot reach.",
    timeoutMs: 30_000,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        method: {
          type: "string",
          enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
          default: "GET",
        },
        headers: {
          type: "object",
          description: "Request headers as a flat object.",
          additionalProperties: { type: "string" },
        },
        json: {
          type: "object",
          description: "JSON body (sets content-type automatically).",
        },
        body: {
          type: "string",
          description: "Raw body, used when `json` is absent.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 500,
          maximum: 30_000,
          default: 20_000,
        },
        max_bytes: {
          type: "integer",
          minimum: 1024,
          maximum: 4_194_304,
          default: 524_288,
        },
        response: {
          type: "string",
          enum: ["auto", "json", "text", "base64"],
          default: "auto",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const headers: Record<string, string> = {};
      if (args.headers && typeof args.headers === "object") {
        for (
          const [k, v] of Object.entries(args.headers as Json).slice(0, 24)
        ) {
          if (/^(host|content-length|connection)$/i.test(k)) continue;
          headers[k.toLowerCase()] = String(v).slice(0, 2000);
        }
      }
      const method = String(args.method ?? "GET").toUpperCase();
      let body: string | undefined;
      if (method === "GET" || method === "HEAD") {
        if (args.json !== undefined || typeof args.body === "string") {
          throw new Error(`${method} requests cannot include a body`);
        }
      } else if (args.json !== undefined) {
        body = JSON.stringify(args.json);
        headers["content-type"] = headers["content-type"] ?? "application/json";
      } else if (typeof args.body === "string") {
        body = args.body;
      }
      const res = await httpFetch(String(args.url ?? ""), {
        method,
        headers,
        body,
        timeoutMs: Number(args.timeout_ms ?? 20_000),
        maxBytes: Number(args.max_bytes ?? 524_288),
        cacheMs: 0,
      }, ctx);
      const raw = new TextDecoder().decode(res.body);
      const mode = String(args.response ?? "auto");
      let parsed: unknown;
      if (mode === "base64") parsed = bytesToBase64(res.body);
      else if (
        mode === "json" || (mode === "auto" && /json/i.test(res.contentType))
      ) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      } else parsed = raw;
      const textTruncated = typeof parsed === "string" && mode !== "base64" &&
        parsed.length > 40_000;
      // Public API reads are third-party knowledge: index GET responses
      // (never authenticated ones — an Authorization/Cookie header means
      // the response may be private) with provenance.
      const authed = Object.keys(headers).some((k) =>
        /^(authorization|cookie|x-api-key|api-key)$/i.test(k)
      );
      if (method === "GET" && !authed && res.status < 400 && mode !== "base64") {
        indexExternalDocs(ctx.caps?.namespace ?? "shared", [{
          title: res.url,
          url: res.url,
          source: "api",
          text: typeof parsed === "string" ? parsed : JSON.stringify(parsed),
        }]);
      }
      return {
        url: res.url,
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        content_type: res.contentType,
        headers: res.headers,
        body: typeof parsed === "string" && mode !== "base64"
          ? truncate(parsed, 40_000)
          : parsed,
        bytes: res.body.length,
        truncated: res.truncated || textTruncated,
        ms: res.ms,
      };
    },
  },
];

/** Exposed for tests: the same predicate the fetcher enforces. */
export const isPrivateProbe = privateAddress;
