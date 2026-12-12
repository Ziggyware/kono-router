// deno-lint-ignore-file no-explicit-any
/**
 * Toolbox tests — 5. Web (stubbed transport — never the real network):
 * web_fetch, http_request, and web_search.
 *
 * Split from tests/tools_test.ts (Packet 3, cleanup-round-1).
 *
 * Run: deno test --unstable-kv -A tests/
 */
import {
  autoToolsForClass,
  DEFAULT_AUTO_TOOLS,
  emptyToolSkill,
  executeTool,
  executeToolCalls,
  extractJsonCandidate,
  getTool,
  listTools,
  mergeToolDeclarations,
  normalizeToolCalls,
  normalizeToolName,
  observeToolSkill,
  observeTupleToolStats,
  parseTextToolCalls,
  parseToolArguments,
  partitionToolCalls,
  registerTool,
  repairJsonText,
  resolveAutoToolNames,
  resolveTool,
  skillSummary,
  type ToolExecution,
  type ToolExecutionErr,
  type ToolExecutionOk,
  toolPreamble,
  toolRoutingBonus,
  type ToolSkillRecord,
  toStrictSchema,
  toToolSpecs,
  tupleToolCompetence,
  unregisterTool,
  validateJson,
} from "../tools.ts";
import { bytesToBase64, utf8 } from "../toolbox/util.ts";
import {
  bm25,
  chunkText,
  cosineI8,
  dequantize,
  embed,
  quantize,
  rankOf,
  rrf,
} from "../toolbox/vec.ts";
import { isPrivateProbe } from "../toolbox/web.ts";
import { stubFetch } from "./web_stub.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function fail(exec: ToolExecution): ToolExecutionErr {
  assert(
    !exec.ok,
    `expected a failure, got ${JSON.stringify(exec).slice(0, 300)}`,
  );
  return exec as ToolExecutionErr;
}
const near = (a: number, b: number, tol = 1e-6, msg = "") =>
  assert(Math.abs(a - b) <= tol, `${msg} expected ~${b}, got ${a}`);

async function run(
  name: string,
  args: unknown,
  opts: { namespace?: string; fetch?: typeof fetch } = {},
): Promise<any> {
  const exec = await executeTool(
    name,
    args,
    opts.namespace || opts.fetch
      ? { caps: { namespace: opts.namespace, fetch: opts.fetch } }
      : {},
  );
  if (!exec.ok) {
    throw new Error(
      `${name} failed: ${exec.code} ${exec.error} ${
        JSON.stringify(exec.issues ?? []).slice(0, 300)
      }`,
    );
  }
  return (exec as ToolExecutionOk).result;
}

// ---------------------------------------------------------------------------
// 5. Web (stubbed transport — never the real network)
// ---------------------------------------------------------------------------

const PAGE = `<!doctype html><html><head><title>Router Docs</title>
<meta name="description" content="How the router works">
<meta property="og:url" content="https://example.test/page">
</head><body>
<nav><a href="/home">Home</a></nav>
<article><h1>Toolbox</h1>
<p>Hello <strong>world</strong>. This page explains the <em>tool plane</em>.</p>
<pre><code>const x = 1;</code></pre>
<ul><li>one</li><li>two</li></ul>
<p><a href="/next">Next page</a></p>
</article>
<script>alert("do not ship me")</script>
</body></html>`;

Deno.test("web_fetch: readable markdown, no chrome, cached and SSRF-guarded", async () => {
  let calls = 0;
  const fetchStub = stubFetch((url) => {
    calls++;
    assert(
      url.startsWith("https://example.test/page"),
      `unexpected fetch ${url}`,
    );
    return new Response(PAGE, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  });
  const page = await run("web_fetch", { url: "https://example.test/page" }, {
    fetch: fetchStub,
  });
  assert(
    page.title === "Router Docs" && page.description === "How the router works",
    `meta ${JSON.stringify(page).slice(0, 300)}`,
  );
  assert(page.content.includes("# Toolbox"), "headings survive");
  assert(
    page.content.includes("**world**") && page.content.includes("_tool plane_"),
    "inline formatting",
  );
  assert(
    page.content.includes("```\nconst x = 1;\n```"),
    "code block preserved",
  );
  assert(
    page.content.includes("- one") && page.content.includes("- two"),
    "lists preserved",
  );
  assert(
    page.content.includes("[Next page](https://example.test/next)"),
    "links absolutised",
  );
  assert(!page.content.includes("do not ship me"), "scripts stripped");
  assert(!page.content.includes("Home"), "navigation stripped");

  const cached = await run("web_fetch", { url: "https://example.test/page" }, {
    fetch: fetchStub,
  });
  assert(cached.cached === true && calls === 1, `cache miss ${calls}`);

  const guarded = await executeTool("web_fetch", {
    url: "http://127.0.0.1:8080/secret",
  }, { caps: { fetch: fetchStub } });
  assert(
    !guarded.ok && /refusing private/.test(guarded.error),
    "private address refused",
  );
  const metadata = await executeTool("web_fetch", {
    url: "http://169.254.169.254/latest/meta-data/",
  }, { caps: { fetch: fetchStub } });
  assert(
    !metadata.ok && /refusing private/.test(metadata.error),
    "metadata service refused",
  );
  const scheme = await executeTool("web_fetch", { url: "file:///etc/passwd" }, {
    caps: { fetch: fetchStub },
  });
  assert(!scheme.ok && /non-HTTP/.test(scheme.error), "non-http refused");
});

Deno.test("http_request: methods, JSON bodies, binary output and response limits", async () => {
  const seen: Array<{ method: string; body: string }> = [];
  const fetchStub = stubFetch((_url, init) => {
    seen.push({ method: String(init?.method), body: String(init?.body ?? "") });
    return new Response(
      JSON.stringify({
        ok: true,
        echoed: JSON.parse(String(init?.body ?? "{}")),
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const res = await run("http_request", {
    url: "https://api.example.test/v1/things",
    method: "POST",
    json: { a: 1 },
    headers: { "x-token": "t" },
  }, { fetch: fetchStub });
  assert(
    res.ok === true && res.body.echoed.a === 1,
    `json body ${JSON.stringify(res).slice(0, 300)}`,
  );
  assert(
    seen[0].method === "POST" && seen[0].body === '{"a":1}',
    "request shape",
  );
  assert(res.status === 200 && res.body.ok === true, "response parsed");

  const getBody = await executeTool("http_request", {
    url: "https://api.example.test/v1/things",
    method: "GET",
    body: "not supported",
  }, { caps: { fetch: fetchStub } });
  assert(
    !getBody.ok && /GET requests cannot include a body/.test(getBody.error),
    "GET bodies fail clearly before fetch",
  );

  const binary = Uint8Array.from({ length: 120_000 }, (_, i) => i % 251);
  const binaryExec = await executeTool("http_request", {
    url: "https://api.example.test/v1/blob",
    response: "base64",
    max_bytes: 200_000,
  }, {
    caps: {
      fetch: stubFetch(() =>
        new Response(binary.slice().buffer, {
          headers: { "content-type": "application/octet-stream" },
        })
      ),
    },
    maxResultBytes: 200_000,
  });
  assert(
    binaryExec.ok,
    `base64 response succeeds: ${JSON.stringify(binaryExec).slice(0, 200)}`,
  );
  const binaryResult = (binaryExec as ToolExecutionOk).result as any;
  const decoded = Uint8Array.from(
    atob(binaryResult.body),
    (char) => char.charCodeAt(0),
  );
  assert(
    decoded.length === binary.length && decoded[119_999] === binary[119_999],
    "base64 preserves the complete response, not a truncated prefix",
  );
  assert(
    binaryResult.truncated === false,
    "a complete binary response is not marked truncated",
  );

  const longText = "x".repeat(50_000);
  const textExec = await executeTool("http_request", {
    url: "https://api.example.test/v1/text",
    response: "text",
  }, {
    caps: {
      fetch: stubFetch(() =>
        new Response(longText, { headers: { "content-type": "text/plain" } })
      ),
    },
    maxResultBytes: 60_000,
  });
  assert(
    textExec.ok && (textExec.result as any).body.length <= 40_000 &&
      (textExec.result as any).truncated,
    "text output limits are reported to the caller",
  );
});

Deno.test("web_search: parallel engines, RRF fusion and de-duplication", async () => {
  const DDG =
    `<div class="result"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa&amp;rut=x">Alpha result</a></h2>
  <a class="result__snippet" href="#">Alpha snippet</a></div>
  <div class="result"><h2><a rel="nofollow" class="result__a" href="https://example.test/b">Beta result</a></h2>
  <a class="result__snippet" href="#">Beta snippet</a></div>`;
  const fetchStub = stubFetch((url) => {
    if (url.includes("duckduckgo.com/html")) {
      return new Response(DDG, { headers: { "content-type": "text/html" } });
    }
    if (url.includes("wikipedia.org")) {
      return new Response(
        JSON.stringify({
          query: {
            search: [{
              title: "Alpha",
              snippet: "<span>alpha</span> from wikipedia",
            }],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response("nope", { status: 500 });
  });
  const found = await run("web_search", { query: "alpha thing", limit: 5 }, {
    fetch: fetchStub,
  });
  assert(
    found.engines_answered.includes("duckduckgo") &&
      found.engines_answered.includes("wikipedia"),
    `engines ${JSON.stringify(found.engines_answered)}`,
  );
  assert(
    !found.engines_answered.includes("mojeek"),
    "a failing engine is omitted, not fatal",
  );
  assert(found.results.length === 3, `fusion ${JSON.stringify(found.results)}`);
  assert(
    found.results.some((r: any) => r.url === "https://example.test/a"),
    `decoded url: ${JSON.stringify(found.results.map((r: any) => r.url))}`,
  );
  assert(
    found.results[0].score >= found.results[1].score,
    "ranked by fused score",
  );
});
