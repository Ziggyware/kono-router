/**
 * Deep research defaults — with kono_research_quality=deep in ctx.locals,
 * web_search silently returns more results and reads the best pages instead
 * of trusting snippets; explicit tool arguments always win. Engines are
 * stubbed; no network.
 */
import { assert } from "./_vendor/std_assert.ts";
import { executeTool } from "../tools.ts";
import type { ExecuteOptions } from "../tool-plane/execute.ts";
import type { ToolExecutionOk } from "../tools.ts";
import { stubFetch } from "./web_stub.ts";

const DDG_EMPTY = `<html><body></body></html>`;
const MOJEEK_EMPTY = `<html><body></body></html>`;
const WIKI_JSON = JSON.stringify({ query: { pages: [] } });

const bingHtml = (n: number) =>
  `<html><body>${Array.from({ length: n }, (_, i) =>
    `<li class="b_algo"><h2><a href="https://example.test/page-${i}">Result ${i} title</a></h2><p>Snippet ${i} about widgets</p></li>`
  ).join("")}</body></html>`;

function makeStub(counter: { bingCount: number | null; pages: string[] }) {
  return stubFetch((url) => {
    if (url.includes("bing.com/search")) {
      const count = Number(new URL(url).searchParams.get("count"));
      counter.bingCount = count;
      return new Response(bingHtml(3), { headers: { "content-type": "text/html" } });
    }
    if (url.includes("duckduckgo.com")) return new Response(DDG_EMPTY, { headers: { "content-type": "text/html" } });
    if (url.includes("mojeek.com")) return new Response(MOJEEK_EMPTY, { headers: { "content-type": "text/html" } });
    if (url.includes("wikipedia.org") || url.includes("wiki/api.php")) {
      return new Response(WIKI_JSON, { headers: { "content-type": "application/json" } });
    }
    if (url.includes("example.test/page-")) {
      counter.pages.push(url);
      return new Response(
        `<html><head><title>Page ${url.split("-").pop()}</title></head><body><article><p>${"real page body text ".repeat(40)}widget facts</p></article></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response("not found", { status: 404 });
  });
}

async function runSearch(args: unknown, locals: Record<string, unknown>) {
  const counter = { bingCount: null as number | null, pages: [] as string[] };
  const options: ExecuteOptions = {
    caps: { fetch: makeStub(counter) },
    locals: locals as ExecuteOptions["locals"],
  };
  const exec = await executeTool("web_search", args, options);
  if (!exec.ok) throw new Error(`web_search failed: ${exec.code} ${exec.error}`);
  return { result: (exec as ToolExecutionOk).result as { pages?: Array<{ url: string }> }, counter };
}

Deno.test("web_search: deep research raises the limit and reads the top pages", async () => {
  // unique queries avoid cross-test cache hits inside one KV namespace
  const { counter, result } = await runSearch(
    { query: "deep-research-probe-alpha-7f3c9", engine: "bing" },
    { research_quality: "deep" },
  );
  assert(counter.bingCount === 12, `deep limit should reach bing as count=12, got ${counter.bingCount}`);
  assert((result.pages?.length ?? 0) === 2, `deep should fetch the top 2 pages, got ${result.pages?.length}`);
});

Deno.test("web_search: standard keeps the legacy defaults", async () => {
  const { counter, result } = await runSearch(
    { query: "deep-research-probe-beta-2b8d41", engine: "bing" },
    {},
  );
  assert(counter.bingCount === 8, `default limit should reach bing as count=8, got ${counter.bingCount}`);
  assert((result.pages?.length ?? 0) === 0, "standard mode reads no pages by default");
});

Deno.test("web_search: explicit tool arguments win over deep defaults", async () => {
  const { counter } = await runSearch(
    { query: "deep-research-probe-gamma-90e1c2", engine: "bing", limit: 4, fetch_pages: 0 },
    { research_quality: "deep" },
  );
  assert(counter.bingCount === 4, `explicit limit respected, got ${counter.bingCount}`);
});
