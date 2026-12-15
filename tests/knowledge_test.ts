// Knowledge tools: fusion/dedupe, abstract rebuild, chunking, and the
// HTML formatter's script/style handling. No network: source fetchers are
// exercised through stubbed caps.fetch where needed.
import { chunkLearned, fuseKnowledge, knowledgeTools, openAlexAbstract, researchTopic } from "../toolbox/knowledge.ts";
import type { ToolContext } from "../toolbox/types.ts";
import { stubFetch } from "./web_stub.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const eq = (a: unknown, b: unknown, msg: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

Deno.test("knowledge: OpenAlex inverted-index abstract rebuilds in order", () => {
  eq(openAlexAbstract({ hello: [1], world: [0, 2] }), "world hello world", "positions order words");
  eq(openAlexAbstract(null), "", "missing abstract is empty, not invented");
});

Deno.test("knowledge: fusion dedupes by DOI and keeps the richer snippet", () => {
  const fused = fuseKnowledge([
    [{ title: "Paper A", url: "https://doi.org/10.1/x", snippet: "short", source: "crossref", doi: "10.1/x", rank: 0 }],
    [{ title: "Paper A", url: "https://example.org/a", snippet: "a much longer abstract", source: "openalex", doi: "10.1/X", citations: 42, rank: 0 }],
    [{ title: "Other", url: "https://example.org/b", snippet: "", source: "arxiv", rank: 0 }],
  ], 8);
  eq(fused.length, 2, "same DOI is one hit");
  assert(fused[0].snippet.includes("longer"), "richer snippet wins");
  eq(fused[0].citations, 42, "citation count merged");
  eq(fused[0].sources.sort(), ["crossref", "openalex"], "both sources credited");
});

Deno.test("knowledge: chunkLearned never emits empty chunks", () => {
  eq(chunkLearned("   \n\n  "), [], "blank text learns nothing");
  eq(chunkLearned("!!! ---"), [], "punctuation-only learns nothing");
  const chunks = chunkLearned("word ".repeat(800));
  assert(chunks.length > 1 && chunks.every((c) => c.trim().length > 0), "long text chunks, none empty");
});

Deno.test("knowledge: research_topic isolates a failing source", async () => {
  const ctx: ToolContext = {
    signal: new AbortController().signal, now: Date.now(), deadlineMs: 30_000, locals: {},
    caps: {
      namespace: "test",
      fetch: stubFetch((url) => {
        if (url.includes("api.openalex.org")) {
          return Response.json({ results: [{ title: "T", doi: "https://doi.org/10.2/y", publication_year: 2025, cited_by_count: 3, authorships: [], abstract_inverted_index: { hi: [0] } }] });
        }
        return new Response("nope", { status: 503 });
      }),
    },
  };
  const found = await researchTopic("topic", "scholarly", 5, ctx);
  eq(found.sources_answered, ["openalex"], "answering source named");
  assert(found.sources_failed.length >= 2, "failed sources named, not hidden");
  eq(found.results[0]?.doi, "10.2/y", "DOI normalised");
  assert(knowledgeTools.some((t) => t.name === "research_topic"), "research_topic registered");
  assert(knowledgeTools.some((t) => t.name === "learn_topic"), "learn_topic registered");
});

Deno.test("html format: script and style bodies format as code, indented", async () => {
  const src = await Deno.readTextFile(new URL("../ui/workspace-kit-editor.js", import.meta.url));
  const slice = src.slice(src.indexOf("// Replace the current selection"), src.indexOf("function kitFormatEditor()"));
  const { wspFormatCode } = new Function("preferences", "document", `${slice}; return { wspFormatCode };`)(
    {}, { execCommand: undefined },
  ) as { wspFormatCode: (code: string, lang?: string) => { code: string; error?: string } };
  const html = `<html><head><style>.a{color:red;margin:0}</style></head><body><div id="x">hi</div>` +
    `<script>const a=1;if(a<2){console.log("x</div>");function f(){return a+1;}}</script>` +
    `<script src="/app.js"></script>` +
    `<script type="application/json">{"b":1,"a":2}</script></body></html>`;
  const out = wspFormatCode(html, "html").code;
  assert(out.includes("      const a=1;") || out.includes("    const a=1;"), `script body indented as code:\n${out}`);
  assert(out.includes("if(a<2) {") || out.includes("if (a<2) {"), "JS block formatted, < comparison intact");
  assert(out.includes('console.log("x</div>");'), "string content untouched");
  assert(out.includes('<script src="/app.js"></script>'), "empty external script stays one line");
  assert(out.includes('"b": 1'), "JSON script formatted as JSON");
  assert(out.includes("color: red;"), "style body formatted as CSS");
  // Idempotent: formatting formatted output changes nothing.
  eq(wspFormatCode(out, "html").code, out, "html format is idempotent");
});
