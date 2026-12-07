// Several loadable examples per tool, each exercising a different capability.
// Ordered so stateful sequences (fs, clipboard, memory, rag, task) run top to bottom.
const TOOL_EXAMPLE_SETS = {
  calculate: [
    { title: "Precedence", args: { expression: "(23*19)+14" } },
    {
      title: "Functions in degrees",
      args: { expression: "sin(30) + sqrt(2)^2 + log(1000)", angle: "deg" },
    },
    {
      title: "Batch with variables",
      args: {
        expressions: ["a*b", "a/b", "gcd(a,b)"],
        variables: { a: 84, b: 36 },
      },
    },
    {
      title: "Statistics & quantiles",
      args: {
        values: [12, 15, 11, 19, 42, 14, 13],
        quantiles: [0.25, 0.5, 0.9],
      },
    },
  ],
  clipboard: [
    {
      title: "Set a slot",
      args: { op: "set", slot: "draft", text: "hello clipboard" },
    },
    {
      title: "Append",
      args: { op: "append", slot: "draft", text: " — appended" },
    },
    { title: "Get", args: { op: "get", slot: "draft" } },
    { title: "List slots", args: { op: "list" } },
    { title: "Undo last change", args: { op: "undo", slot: "draft" } },
  ],
  crypto: [
    {
      title: "SHA-256 digest",
      args: { op: "digest", algorithm: "sha-256", data: "kono-router" },
    },
    {
      title: "HMAC",
      args: {
        op: "hmac",
        algorithm: "sha-256",
        key: "secret",
        data: "message",
      },
    },
    { title: "UUIDv7 ×3", args: { op: "id", id_kind: "uuid7", count: 3 } },
    {
      title: "base64url encode",
      args: { op: "encode", encoding: "base64url", data: "hello world?" },
    },
    {
      title: "Sign a JWT",
      args: {
        op: "jwt_sign",
        payload: { sub: "42", role: "admin" },
        secret: "s3cret",
      },
    },
  ],
  data: [
    {
      title: "JSONPath filter",
      args: {
        op: "query",
        data: {
          users: [{ name: "Ada", role: "admin" }, { name: "Bo", role: "user" }],
        },
        path: "$.users[?(@.role == 'admin')].name",
      },
    },
    {
      title: "CSV → JSON",
      args: {
        op: "convert",
        data: "name,age\nAda,36\nBo,29",
        from: "csv",
        to: "json",
      },
    },
    {
      title: "Sort, pick, limit",
      args: {
        op: "transform",
        data: [{ n: "b", v: 2 }, { n: "a", v: 5 }, { n: "c", v: 1 }],
        sort_by: "v",
        sort_desc: true,
        pick: ["n", "v"],
        limit: 2,
      },
    },
    {
      title: "Validate + coerce",
      args: {
        op: "validate",
        data: { age: "36" },
        schema: {
          type: "object",
          properties: { age: { type: "integer" } },
          required: ["age"],
        },
        coerce: true,
      },
    },
  ],
  embed: [
    {
      title: "Semantic comparison",
      args: {
        text: "fast inference router",
        compare_to: ["low latency llm gateway", "banana bread recipe"],
      },
    },
    {
      title: "Embedding summary",
      args: { text: "vector embeddings for retrieval", format: "summary" },
    },
  ],
  fs_write: [
    {
      title: "Create a file",
      args: {
        path: "notes/todo.md",
        content: "# Todo\n- ship tool tabs\n- test fs_move\n",
      },
    },
    {
      title: "Append mode",
      args: {
        path: "notes/todo.md",
        content: "- append a line\n",
        mode: "append",
      },
    },
    {
      title: "Scratch file",
      args: { path: "scratch.txt", content: "temporary" },
    },
  ],
  fs_read: [
    { title: "Read whole file", args: { path: "notes/todo.md" } },
    {
      title: "Line range",
      args: { path: "notes/todo.md", offset: 2, limit: 2 },
    },
  ],
  fs_list: [
    { title: "Workspace root", args: {} },
    { title: "Glob *.md", args: { glob: "**/*.md" } },
  ],
  fs_grep: [
    {
      title: "Regex with context",
      args: { pattern: "ship|test", flags: "i", context: 1 },
    },
    {
      title: "Scoped to a folder",
      args: { pattern: "todo", path: "notes", flags: "i" },
    },
  ],
  fs_patch: [
    {
      title: "Dry-run an edit",
      args: {
        path: "notes/todo.md",
        edits: [{ old: "ship tool tabs", new: "shipped tool tabs" }],
        dry_run: true,
      },
    },
    {
      title: "Apply an edit",
      args: {
        path: "notes/todo.md",
        edits: [{ old: "ship tool tabs", new: "shipped tool tabs" }],
      },
    },
    {
      title: "Apply a unified diff (alternative)",
      args: {
        path: "notes/todo.md",
        patch:
          "--- a/notes/todo.md\n+++ b/notes/todo.md\n@@ -1,2 +1,2 @@\n-# Todo\n+# Project todo\n - ship tool tabs\n",
      },
    },
  ],
  ws_check: [
    { title: "Check the whole project", args: {} },
    { title: "Only files under src/", args: { path: "src" } },
  ],
  app_debug: [
    { title: "Static + last preview run", args: {} },
    { title: "Wait for the current files to run", args: { wait_ms: 6000 } },
  ],
  app_test: [
    {
      title: "Check accessible control state",
      args: {
        steps: [{ click: "#menu" }, {
          expect: "#menu",
          attributes: { "aria-expanded": "true" },
          classes: ["open"],
        }],
      },
    },
    { title: "Run every saved test", args: { all: true } },
  ],
  fs_move: [
    {
      title: "Rename a file",
      args: { from: "notes/todo.md", to: "notes/done.md" },
    },
    { title: "Move a folder", args: { from: "notes", to: "archive/notes" } },
  ],
  fs_delete: [
    { title: "Delete a file", args: { path: "scratch.txt" } },
    { title: "Delete a folder", args: { path: "archive", recursive: true } },
  ],
  http_request: [
    {
      title: "GET text",
      args: { method: "GET", url: "https://api.github.com/zen" },
    },
    {
      title: "POST JSON",
      args: {
        method: "POST",
        url: "https://httpbin.org/post",
        json: { hello: "world" },
      },
    },
    {
      title: "HEAD only",
      args: { method: "HEAD", url: "https://example.com" },
    },
  ],
  memory_write: [
    {
      title: "Store a preference",
      args: {
        text: "Prefers brutalist, minimal interfaces",
        tags: ["prefs"],
        kind: "preference",
        importance: 0.8,
      },
    },
    {
      title: "Store a decision",
      args: {
        text: "Lanes rank by credibility-shrunk IQ",
        tags: ["router"],
        kind: "decision",
      },
    },
  ],
  memory_recall: [
    {
      title: "Semantic recall",
      args: { query: "interface preferences", k: 5 },
    },
    {
      title: "Filter by tag & kind",
      args: { query: "router ranking", tags: ["router"], kind: "decision" },
    },
  ],
  memory_graph: [
    { title: "Graph stats", args: { op: "stats" } },
  ],
  memory_forget: [
    { title: "Forget by query", args: { query: "brutalist", limit: 1 } },
    { title: "Forget by tag", args: { tag: "router" } },
  ],
  rag_index: [
    {
      title: "Index two documents",
      args: {
        collection: "default",
        docs: [{
          id: "hedge",
          text:
            "The router hedges requests across endpoints using survival-quantile optimal stopping.",
        }, {
          id: "iq",
          text:
            "Effective IQ is the model-name prior shrunk toward the population mean by earned trust.",
        }],
      },
    },
  ],
  rag_search: [
    {
      title: "Hybrid search",
      args: { query: "how does hedging work", collection: "default", k: 3 },
    },
    {
      title: "BM25 only",
      args: {
        query: "population mean",
        collection: "default",
        mode: "bm25",
        k: 2,
      },
    },
  ],
  rag_collections: [
    { title: "Inspect default collection", args: { collection: "default" } },
  ],
  task: [
    {
      title: "Add a task",
      args: { op: "add", title: "Ship tool tabs", priority: 1 },
    },
    { title: "List with done", args: { op: "list", include_done: true } },
  ],
  text: [
    {
      title: "Extract emails",
      args: {
        op: "extract",
        kind: "emails",
        text: "Mail ada@x.io or bo@y.dev for access.",
      },
    },
    {
      title: "Similarity ranking",
      args: {
        op: "similarity",
        text: "fast inference router",
        candidates: [
          "high speed llm gateway",
          "database migration script",
          "realtime text router",
        ],
      },
    },
    {
      title: "Line diff",
      args: {
        op: "diff",
        text: "alpha\nbeta\ngamma",
        other: "alpha\nBETA\ngamma\ndelta",
      },
    },
    {
      title: "Regex replace",
      args: {
        op: "replace",
        text: "2026-11-05",
        pattern: "(\\d+)-(\\d+)-(\\d+)",
        replacement: "$3/$2/$1",
      },
    },
    {
      title: "Template",
      args: {
        op: "template",
        text: "Hi {{user.name}}, you have {{count}} alerts",
        vars: { user: { name: "Ada" }, count: 3 },
      },
    },
    {
      title: "Corpus stats",
      args: {
        op: "stats",
        text: "The quick brown fox jumps over the lazy dog. The dog sleeps.",
      },
    },
  ],
  time: [
    { title: "Now in a zone", args: { op: "now", zone: "America/Chicago" } },
    {
      title: "Parse ISO",
      args: { op: "parse", value: "2026-11-05T06:26:00-06:00" },
    },
    {
      title: "Add a duration",
      args: { op: "add", value: "2026-11-05", duration: "P1DT2H" },
    },
    {
      title: "Difference in days",
      args: { op: "diff", value: "2026-01-01", other: "2026-11-05", unit: "d" },
    },
    {
      title: "Convert zone",
      args: {
        op: "convert",
        value: "2026-11-05T12:00:00Z",
        zone: "Asia/Tokyo",
      },
    },
  ],
  web_fetch: [
    {
      title: "Page as markdown",
      args: { url: "https://example.com", format: "markdown" },
    },
    {
      title: "JSON API",
      args: {
        url: "https://api.github.com/repos/denoland/deno",
        format: "json",
      },
    },
  ],
  web_search: [
    { title: "Quick search", args: { query: "deno kv", limit: 3 } },
    {
      title: "Wikipedia engine",
      args: { query: "Kalman filter", engine: "wikipedia", limit: 3 },
    },
    {
      title: "Search + read pages",
      args: { query: "openai images api", limit: 3, fetch_pages: 1 },
    },
  ],
  router_health: [{ title: "Best tuples", args: { section: "best" } }, {
    title: "Coverage",
    args: { section: "coverage" },
  }],
  router_catalog: [{
    title: "Code lane top 5",
    args: { mode: "code", limit: 5 },
  }, {
    title: "Min IQ filter",
    args: { mode: "smart", min_iq: 0.7, limit: 5 },
  }],
  router_lane: [{
    title: "Route a prompt",
    args: { prompt: "write a quicksort in rust", limit: 5 },
  }],
  router_models: [{
    title: "Filter models",
    args: { filter: "qwen", limit: 10 },
  }],
  router_endpoints: [{ title: "Endpoints", args: { limit: 10 } }],
  router_capabilities: [{ title: "File tools", args: { kind: "files" } }],
  router_trace: [{ title: "Recent traces", args: { limit: 5 } }],
  forge_tool: [{
    title: "Forge word_count",
    args: {
      name: "word_count",
      description: "Counts words and characters in a text.",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      code:
        'const t = String(args.text ?? "");\nreturn { words: t.split(/\\s+/).filter(Boolean).length, chars: t.length };',
    },
  }],
  retire_tool: [{ title: "Retire word_count", args: { name: "word_count" } }],
};

let exIdx = 0, exTool = "";
const exRuns = new Map(); // "tool#idx" -> last response, shown in the response pane
function exampleArgs(name) {
  if (TOOL_EXAMPLE_SETS[name]?.length) {
    return TOOL_EXAMPLE_SETS[name][
      Math.min(exIdx, TOOL_EXAMPLE_SETS[name].length - 1)
    ].args;
  }
  if (TOOL_EXAMPLES[name]?.request) return TOOL_EXAMPLES[name].request;
  if (TOOL_SEEDS[name]) return TOOL_SEEDS[name];
  const props = toolList.find((t) => t.name === name)?.parameters?.properties ??
    {};
  const required =
    toolList.find((t) => t.name === name)?.parameters?.required ?? [];
  const keys = required.length ? required : Object.keys(props).slice(0, 1);
  const out = {};
  for (const k of keys) {
    const sch = props[k] ?? {};
    const type = Array.isArray(sch.type) ? sch.type[0] : sch.type;
    out[k] = sch.default !== undefined
      ? sch.default
      : sch.enum
      ? sch.enum[0]
      : type === "integer" || type === "number"
      ? 1
      : type === "boolean"
      ? false
      : type === "array"
      ? []
      : type === "object"
      ? {}
      : "";
  }
  return out;
}

const CAT_COLOR = {
  compute: "--blue",
  data: "--vio",
  system: "--warn",
  web: "--ok",
  memory: "--vio",
  router: "--acc",
};
function toolCategoryOf(t) {
  const n = t.name, k = t.kind || "";
  if (["calculate", "crypto", "time"].includes(n) || k.includes("compute")) {
    return "compute";
  }
  if (["data", "text", "embed"].includes(n)) return "data";
  if (n.startsWith("fs_") || ["clipboard", "task"].includes(n)) return "system";
  if (n.startsWith("web_") || n.startsWith("http_")) return "web";
  if (n.startsWith("memory_") || n.startsWith("rag_")) return "memory";
  if (n.startsWith("router_")) return "router";
  return "compute";
}

async function loadTools() {
  try {
    const flavor = $("#tflavor").value;
    const d = await req(`/v1/tools?flavor=${encodeURIComponent(flavor)}`, {
      admin: true,
    });
    toolList = d.data ?? [];
    toolSkills = d.skills ?? {};
    toolTotals = d.totals ?? {};
    toolAgent = d.agent ?? {};
    toolWire = d.wire ?? { flavor, tools: [] };
    toolPlane = d.plane ?? toolPlane;
    toolEnabled = d.enabled !== false;
    if (!activeTool && toolList.length) activeTool = toolList[0];
    renderTools();
  } catch (e) {
    toast("tools: " + e.message, true);
  }
}
