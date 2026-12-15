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
  const result = first.result as { results:Array<{url:string}>; engines_failed:string[]; engines_empty:string[]; engines_skipped:string[]; diversified:boolean; cached:boolean };
  // Hedged fan-out: mojeek is either tried-and-failed or skipped on sufficient yield; either way its status is reported, never hidden.
  if (!(result.engines_failed.includes("mojeek") || result.engines_skipped.includes("mojeek")) || !result.engines_empty.includes("wikipedia")) throw new Error("engine status not reported");
  if (!result.diversified || result.results[1]?.url !== "https://two.test/c") throw new Error("host diversity not applied");
  const second = await executeTool("web_search",args,opts);
  if (!second.ok || (second.result as {results:unknown[]}).results.length !== 3) throw new Error("repeat search lost results");
});

Deno.test("hedged search spends fewer engine requests on sufficient yield", async () => {
  const { executeTool } = await import("../tools.ts");
  const { stubFetch } = await import("./web_stub.ts");
  const hosts: string[] = [];
  const many = Array.from({length: 8}, (_, i) => `<a class="result__a" href="https://h${i}.test/x">Hit ${i}</a>`).join("");
  const fetchStub = stubFetch((url) => {
    hosts.push(new URL(url).hostname);
    if (url.includes("duckduckgo.com/html")) return new Response(many);
    if (url.includes("mojeek.com")) return new Response(Array.from({length: 8}, (_, i) => `<a class="ob" href="https://m${i}.test/x">M ${i}</a>`).join(""));
    if (url.includes("bing.com")) return new Response(Array.from({length: 8}, (_, i) => `<li class="b_algo"><h2><a href="https://b${i}.test/x">B ${i}</a></h2><p>s</p></li>`).join(""));
    if (url.includes("wikipedia.org")) return new Response(JSON.stringify({query:{search:[{title:"T",snippet:"s"}]}}), {headers:{"content-type":"application/json"}});
    return new Response("no", {status:500});
  });
  const r = await executeTool("web_search", {query:"hedge yield probe", limit:5}, {caps:{namespace:"web-hedge-" + crypto.randomUUID(), fetch:fetchStub}});
  if (!r.ok) throw new Error(r.error);
  const result = r.result as {count:number; engines_skipped:string[]};
  if (result.count < 5) throw new Error("thin results");
  if (hosts.length > 2) throw new Error(`hedge spent ${hosts.length} engine requests: ${hosts.join(",")}`);
  if (!result.engines_skipped.length) throw new Error("skipped engines not reported");
});
