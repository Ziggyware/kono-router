import { diversifyHits, search } from "../toolbox/web/search.ts";
Deno.test("diversity spreads hosts without losing ranked order within hosts", () => {
  const hits = [{url:"https://a.test/1"}, {url:"https://www.a.test/2"}, {url:"https://b.test/1"}, {url:"https://c.test/1"}, {url:"https://b.test/2"}];
  const result = diversifyHits(hits, 5).map((h) => h.url);
  if (result.join() !== [hits[0],hits[2],hits[3],hits[1],hits[4]].map(h=>h.url).join()) throw new Error("unexpected host order");
  if (diversifyHits(hits, 2).length !== 2) throw new Error("limit ignored");
  if (hits.length !== 5) throw new Error("mutated input");
});
Deno.test("search rejects unknown engines without network requests", async () => {
  let failed = false;
  try { await search("x", { engine:"unknown", ctx: {} as never }); } catch { failed = true; }
  if (!failed) throw new Error("unknown engine accepted");
});

Deno.test("web search exposes partial failures and does not cache degraded searches", async () => {
  const { executeTool } = await import("../tools.ts");
  const { stubFetch } = await import("./web_stub.ts");
  let calls = 0;
  const fetchStub = stubFetch((url) => {
    calls++;
    if (url.includes("duckduckgo.com/html")) return new Response('<a class="result__a" href="https://one.test/a">One</a><a class="result__a" href="https://one.test/b">Two</a><a class="result__a" href="https://two.test/c">Three</a>');
    if (url.includes("wikipedia.org")) return new Response(JSON.stringify({query:{search:[]}}), {headers:{"content-type":"application/json"}});
    return new Response("unavailable", {status:500});
  });
  const opts = {caps:{namespace:"web-diversity-" + crypto.randomUUID(),fetch:fetchStub}};
  const args = {query:"diversity partial test",limit:3,diversify:true};
  const first = await executeTool("web_search",args,opts);
  if (!first.ok) throw new Error(first.error);
  const result = first.result as { results:Array<{url:string}>; engines_failed:string[]; engines_empty:string[]; diversified:boolean; cached:boolean };
  if (!result.engines_failed.includes("mojeek") || !result.engines_empty.includes("wikipedia")) throw new Error("engine status not reported");
  if (!result.diversified || result.results[1]?.url !== "https://two.test/c") throw new Error("host diversity not applied");
  const before=calls;
  const second = await executeTool("web_search",args,opts);
  if (!second.ok || (second.result as {cached:boolean}).cached || calls <= before) throw new Error("degraded search cached");
});
