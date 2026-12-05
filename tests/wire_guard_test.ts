// deno-lint-ignore-file no-explicit-any
/**
 * Regression tests for raw HTTP headers and HTML documents leaking into chat.
 *
 * Run: deno test --unstable-kv -A tests/wire_guard_test.ts
 */
import { collectUpstream, detectWireBlob, extractJsonDelta, openUpstream, sanitizeUpstreamError, verifyCleanText } from "../engine/dispatch.ts";
import { degradationMessage } from "../routes/chat-dispatch.ts";
import { app } from "../main.ts";

const test = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const assert = (v: unknown, msg: string) => { if (!v) throw new Error(msg); };
const realFetch = globalThis.fetch;

const HTML_PAGE = [
  "<!DOCTYPE html>",
  '<html lang="en">',
  "  <head>",
  '    <meta charset="utf-8">',
  "    <title>Welcome to Example Proxy</title>",
  "    <style>body { margin: 0; }</style>",
  "  </head>",
  "  <body>",
  "    <header><h1>Example Proxy</h1></header>",
  "    <main><p>An ordinary landing page with no rate-limit or blocked phrases.</p></main>",
  "  </body>",
  "</html>",
].join("\n");

const RAW_HTTP = "HTTP/1.1 200 OK\r\n" +
  "Date: Sat, 05 Dec 2026 04:00:00 GMT\r\n" +
  "Server: Apache/2.4.58\r\n" +
  "Content-Type: text/html; charset=UTF-8\r\n" +
  "\r\n" + HTML_PAGE;

function sse(fragments: string[]): Response {
  const body = fragments.map((text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`).join("") +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function jsonCompletion(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }), {
    status: 200, headers: { "content-type": "application/json" },
  });
}

async function expectPoison(fn: () => unknown | Promise<unknown>, label: string): Promise<void> {
  let thrown = "";
  try { await fn(); } catch (e) { thrown = e instanceof Error ? e.message : String(e); }
  assert(thrown.includes("POISON_SOFTBLOCK"), `${label}: expected POISON_SOFTBLOCK, got ${thrown || "no error"}`);
}

test("detectWireBlob flags HTTP wire dumps and HTML documents, not code or prose", () => {
  const bad: Array<[string, string]> = [
    [HTML_PAGE, "html_document"],
    [RAW_HTTP, "http_headers"],
    ["HTTP/2 200\ncontent-type: text/html\nserver: envoy\n\n<html><body>hi</body></html>", "http_headers"],
    ["Content-Type: text/html; charset=utf-8\r\nServer: nginx\r\n\r\n<html><body>x</body></html>", "http_headers"],
    ["Date: Sat, 05 Dec 2026 04:00:00 GMT\nServer: nginx\nContent-Length: 42\n\nupstream page", "http_headers"],
    ["<html>\n\t<head>\n\t\t<title>Tab indented</title>\n\t</head>\n</html>", "html_document"],
    ['<head><meta charset="utf-8"><title>No doctype</title></head><p>body</p>', "html_document"],
    ["<body>\n<div>fragment page</div>\n</body>", "html_document"],
    ['<meta charset="utf-8">\n<title>Sign in</title>\n<style>body{margin:0}</style>', "html_document"],
    ['<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body>x</body></html>', "html_document"],
    ["Intro paragraph that is long enough to pass the commit gate without any trouble at all.\n\n" + HTML_PAGE, "html_document"],
  ];
  for (const [text, kind] of bad) {
    assert(detectWireBlob(text) === kind, `expected ${kind} for ${JSON.stringify(text.slice(0, 60))}`);
  }

  const clean = [
    "4",
    "A short plain-text answer.",
    "<!DOCTYPE html>",
    "<!DOCTYPE html>\nPut that on the first line of every HTML5 document.",
    "The HTML5 doctype is `<!DOCTYPE html>`.",
    '<meta charset="utf-8">\nPut this first inside your <head>.',
    "Use <header> and </header> around <h1>Title</h1>.",
    "Here is the file:\n```html\n" + HTML_PAGE + "\n```",
    "Tilde fence:\n~~~html\n" + HTML_PAGE + "\n~~~",
    "    <!doctype html>\n    <html><head><title>indented code</title></head></html>",
    "Here is the code:\n\n    <!doctype html>\n    <html>\n      <head><title>x</title></head>\n    </html>",
    "Authorization: Bearer sk-example\nContent-Type: application/json\n\nSend both headers on every request.",
    "HTTP/1.1 200 OK means the request succeeded. Use `Content-Type: text/html` for pages.",
  ];
  for (const text of clean) {
    assert(detectWireBlob(text) === null, `false positive wire blob: ${JSON.stringify(text.slice(0, 60))}`);
    verifyCleanText(text);
  }
});

test("openUpstream rejects HTML/HTTP upstreams before committing any head tokens", async () => {
  const cases: Array<[string, Response]> = [
    ["200 text/html", new Response(HTML_PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })],
    ["xhtml content-type", new Response(HTML_PAGE, { status: 200, headers: { "content-type": "application/xhtml+xml" } })],
    ["raw HTTP in text/plain", new Response(RAW_HTTP, { status: 200, headers: { "content-type": "text/plain" } })],
    ["HTML mislabeled application/json", new Response(HTML_PAGE, { status: 200, headers: { "content-type": "application/json" } })],
    ["HTML inside SSE delta", sse([HTML_PAGE])],
    ["raw HTTP inside SSE delta", sse([RAW_HTTP])],
  ];
  for (const [label, make] of cases) {
    globalThis.fetch = (() => Promise.resolve(make.clone())) as typeof fetch;
    try {
      await expectPoison(async () => {
        const up = await openUpstream("https://up.test/v1/chat/completions", {}, { model: "x", messages: [] }, new AbortController().signal);
        const leaked = up.head.map((d) => d.content ?? "").join("");
        assert(!leaked, `${label}: head leaked ${JSON.stringify(leaked.slice(0, 60))}`);
        await collectUpstream(up);
      }, label);
    } finally { globalThis.fetch = realFetch; }
  }
});

test("mid-stream HTML dump after clean prose is cut before any tag is yielded", async () => {
  const prose = "Here is a complete introductory explanation that passes the sixty-four character commit threshold cleanly.\n\n";
  globalThis.fetch = (() => Promise.resolve(sse([prose, "<!DOCTYPE html>\n", "<html><head><title>late</title></head><body>bad</body></html>"]))) as typeof fetch;
  try {
    const up = await openUpstream("https://up.test/v1/chat/completions", {}, { model: "x", messages: [] }, new AbortController().signal);
    let seen = up.head.map((d) => d.content ?? "").join("");
    await expectPoison(async () => {
      for await (const d of up.tail) seen += d.content ?? "";
    }, "late html");
    assert(!seen.includes("<!DOCTYPE") && !seen.includes("<html"), `late HTML reached consumer: ${JSON.stringify(seen.slice(-80))}`);
  } finally { globalThis.fetch = realFetch; }
});

test("plain-text and fenced-HTML upstreams still complete byte-for-byte", async () => {
  const fenced = "Here is the complete page:\n```html\n" + HTML_PAGE + "\n```\n\nSave it as index.html.";
  for (const [content, res] of [
    ["Plain text upstream answer with normal sentences and punctuation.", new Response("Plain text upstream answer with normal sentences and punctuation.", { status: 200, headers: { "content-type": "text/plain" } })],
    [fenced, new Response(fenced, { status: 200, headers: { "content-type": "text/plain" } })],
    [fenced, sse([fenced.slice(0, 30), fenced.slice(30, 90), fenced.slice(90)])],
    [fenced, sse(fenced.match(/[\s\S]{1,7}/g) ?? [fenced])],
    ["<!DOCTYPE html>", sse(["<!DOC", "TYPE html>"])],
    ["<!DOCTYPE html>\nPut that on the first line of every HTML5 document.", sse(["<!DOCTYPE html>\n", "Put that on the first line of every HTML5 document."])],
    [fenced, jsonCompletion(fenced)],
  ] as Array<[string, Response]>) {
    globalThis.fetch = (() => Promise.resolve(res)) as typeof fetch;
    try {
      const out = await collectUpstream(await openUpstream("https://up.test/v1/chat/completions", {}, { model: "x", messages: [] }, new AbortController().signal));
      assert(out.content === content, `content altered: ${JSON.stringify(out.content.slice(0, 80))}`);
    } finally { globalThis.fetch = realFetch; }
  }
});

test("upstream errors and degraded notices never carry HTML tags or header blocks", () => {
  for (const payload of [
    { error: { message: "<html><body>Upstream broke</body></html>" } },
    { error: { message: RAW_HTTP } },
    { error: { message: 'HTTP 502: <head><meta charset="utf-8"></head> failed' } },
  ]) {
    let msg = "";
    try { extractJsonDelta(payload); } catch (e) { msg = (e as Error).message; }
    assert(msg.startsWith("UPSTREAM_ERR:"), `lost prefix: ${msg}`);
    assert(!/<[a-z!/]/i.test(msg) && !msg.includes("Content-Type:") && !msg.includes("Server:"), `unsanitized error: ${msg}`);
    const notice = degradationMessage(5, 3, msg);
    assert(notice.includes("No upstream model endpoint"), "missing degraded explanation");
    assert(!/<[a-z!/]/i.test(notice) && !notice.includes("Content-Type:"), `unsanitized notice: ${notice}`);
  }
  assert(sanitizeUpstreamError("HTTP_502: <html><body>bad</body></html>") === "HTTP_502: upstream returned an HTML page", "blob replacement");
});

for (const stream of [false, true]) {
  test(`chat fails over past HTML/header upstreams to a clean endpoint (stream=${stream})`, async () => {
    const answer = "A clean model answer after skipping the proxy's HTML landing page and raw header dump.";
    let posts = 0;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return Promise.resolve(new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } }));
      posts++;
      if (posts % 3 === 1) return Promise.resolve(new Response(HTML_PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
      if (posts % 3 === 2) return Promise.resolve(new Response(RAW_HTTP, { status: 200, headers: { "content-type": "text/plain" } }));
      return Promise.resolve(sse([answer]));
    }) as typeof fetch;
    try {
      const res = await app.fetch(new Request("https://router.test/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "free:fast", messages: [{ role: "user", content: "Say hello plainly." }], stream }),
      }));
      const raw = await res.text();
      assert(res.status === 200 && res.headers.get("x-kono-degraded") !== "1", `unexpected status/degraded: ${res.status}`);
      assert(!raw.includes("<!DOCTYPE") && !raw.includes("<html") && !raw.includes("HTTP/1.1") && !raw.includes("Server: Apache"), `wire pollution in response: ${raw.slice(0, 300)}`);
      if (stream) {
        const content = raw.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "").join("");
        assert(content === answer && raw.includes("[DONE]"), `bad stream content: ${content}`);
      } else {
        const body = JSON.parse(raw);
        assert(body.kono?.degraded !== true && body.choices?.[0]?.message?.content === answer, `bad body: ${raw.slice(0, 300)}`);
      }
    } finally { globalThis.fetch = realFetch; }
  });
}

for (const stream of [false, true]) {
  test(`all-HTML mesh degrades cleanly with zero markup in payload (stream=${stream})`, async () => {
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return Promise.resolve(new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } }));
      return Promise.resolve(new Response(RAW_HTTP, { status: 200, headers: { "content-type": "text/plain" } }));
    }) as typeof fetch;
    try {
      const res = await app.fetch(new Request("https://router.test/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "free:fast", messages: [{ role: "user", content: "Hello" }], stream }),
      }));
      const raw = await res.text();
      assert(res.status === 200, `expected 200, got ${res.status}`);
      assert(!raw.includes("<!DOCTYPE") && !raw.includes("<html") && !raw.includes("HTTP/1.1") && !raw.includes("Content-Type: text/html"), `markup leaked: ${raw.slice(0, 300)}`);
      assert(raw.includes("No upstream model endpoint") && raw.includes('"degraded":true'), `missing degraded status: ${raw.slice(0, 300)}`);
      if (!stream) assert(res.headers.get("x-kono-degraded") === "1", "missing degraded header");
    } finally { globalThis.fetch = realFetch; }
  });
}
