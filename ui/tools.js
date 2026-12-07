// =====================================================================
// TOOLS — the ASCK-T tool plane: registry, learned skill, live runner
// =====================================================================
let toolList = [],
  toolSkills = {},
  toolTotals = {},
  toolAgent = {},
  toolWire = { flavor: "openai", tools: [] };
let toolPlane = "asck-t-v2",
  toolEnabled = true,
  toolOpen = null,
  tsort = { k: "name", d: 1 };
let activeTool = null, currentToolCat = "all", toolMode = "form";

const TOOL_SEEDS = {
  calculate: { expression: "(23*19)+14" },
  data: { op: "query", data: { a: { b: [10, 20, 30] } }, path: "$.a.b[1]" },
  text: {
    op: "similarity",
    text: "gpt-4o-mini",
    candidates: ["gpt-4o", "claude-3-5-sonnet", "gpt-4o-mini-2024"],
  },
  time: { op: "now" },
  crypto: { op: "digest", algorithm: "sha-256", data: "kono-router" },
  web_search: { query: "deno kv", limit: 3 },
  web_fetch: { url: "https://example.com" },
  http_request: { method: "GET", url: "https://api.github.com/zen" },
  fs_write: {
    path: "notes.md",
    content: "# Notes\nwritten by the tool plane\n",
  },
  fs_read: { path: "notes.md" },
  fs_list: { path: "" },
  fs_grep: { pattern: "tool" },
  fs_patch: { path: "notes.md", edits: [{ old: "plane", new: "plane v2" }] },
  fs_delete: { path: "notes.md" },
  clipboard: { op: "set", slot: "draft", text: "hello clipboard" },
  task: { op: "add", title: "ship ASCK-T v2", priority: 1 },
  memory_write: {
    text: "The user prefers TypeScript.",
    tags: ["user"],
    importance: 0.8,
  },
  memory_recall: { query: "what does the user prefer?", k: 3 },
  memory_forget: { query: "typescript" },
  memory_graph: { limit: 10 },
  rag_index: {
    collection: "default",
    docs: [{
      id: "n",
      source: "notes",
      text: "The router fuses BM25 with dense vectors.",
    }],
  },
  rag_search: { collection: "default", query: "how are vectors fused?", k: 3 },
  rag_collections: { collection: "default" },
  embed: { text: "retrieval augmented generation" },
  router_capabilities: {},
  router_catalog: { mode: "tools", limit: 5 },
  router_health: { section: "tool_plane" },
  router_models: { filter: "free:", limit: 10 },
  router_endpoints: { limit: 5 },
  router_lane: { prompt: "write a python function", with_tools: true },
  router_trace: { limit: 5 },
};

const TOOL_EXAMPLES = {
  calculate: {
    title: "Exact arithmetic & functions",
    request: { expression: "(23 * 19) + 14 / (2.5 - 0.5)" },
    response: {
      ok: true,
      result: 444,
      expression: "(23 * 19) + 14 / (2.5 - 0.5)",
      ms: 0.8,
    },
  },
  data: {
    title: "JSONPath Query & Projection",
    request: {
      op: "query",
      data: {
        users: [{ id: 1, name: "Ada", role: "admin" }, {
          id: 2,
          name: "Alan",
          role: "developer",
        }],
      },
      path: "$.users[?(@.role == 'admin')].name",
    },
    response: { ok: true, matches: ["Ada"], count: 1 },
  },
  text: {
    title: "Semantic & string similarity ranking",
    request: {
      op: "similarity",
      text: "fast inference router",
      candidates: [
        "high speed llm gateway",
        "database migration script",
        "realtime text router",
      ],
    },
    response: {
      ok: true,
      best: "high speed llm gateway",
      score: 0.84,
      ranked: [{ candidate: "high speed llm gateway", score: 0.84 }],
    },
  },
  time: {
    title: "Current timestamp with IANA timezone",
    request: { op: "now", zone: "America/New_York" },
    response: {
      ok: true,
      iso: "2026-11-04T12:00:00-05:00",
      epoch_ms: 1793800800000,
      zone: "America/New_York",
    },
  },
  crypto: {
    title: "Cryptographic hash digest",
    request: { op: "digest", algorithm: "sha-256", data: "kono-router-asck" },
    response: {
      ok: true,
      algorithm: "sha-256",
      digest:
        "b5d4045c3f466fa91fe2cc6abe79232a1a57cdf104f7a26e716e0a1e2789df78",
      bytes: 32,
    },
  },
  web_search: {
    title: "Search the web with rank fusion",
    request: { query: "modern web components 2026", limit: 3 },
    response: {
      ok: true,
      query: "modern web components 2026",
      count: 3,
      results: [{
        title: "Web Components in 2026",
        url: "https://developer.mozilla.org",
        snippet: "Modern declarative custom elements with shadow DOM...",
      }],
    },
  },
  web_fetch: {
    title: "Fetch readable content as clean Markdown",
    request: { url: "https://example.com" },
    response: {
      ok: true,
      status: 200,
      markdown:
        "# Example Domain\nThis domain is for use in illustrative examples.",
      bytes: 1256,
    },
  },
  http_request: {
    title: "Execute arbitrary HTTP request",
    request: { method: "GET", url: "https://api.github.com/zen" },
    response: { ok: true, status: 200, data: "Design for failure." },
  },
  fs_write: {
    title: "Write sandboxed file to virtual filesystem",
    request: {
      path: "app.config.json",
      content: '{\n  "theme": "ocean",\n  "telemetry": true\n}',
    },
    response: { ok: true, path: "app.config.json", bytes: 49, created: true },
  },
  fs_read: {
    title: "Read sandboxed file from virtual filesystem",
    request: { path: "app.config.json" },
    response: {
      ok: true,
      path: "app.config.json",
      content: '{\n  "theme": "ocean",\n  "telemetry": true\n}',
      bytes: 49,
    },
  },
  fs_list: {
    title: "List sandboxed files",
    request: { path: "" },
    response: {
      ok: true,
      files: [{
        path: "app.config.json",
        bytes: 49,
        updated: "2026-11-04T12:00:00Z",
      }],
    },
  },
  fs_grep: {
    title: "Search inside virtual filesystem files",
    request: { pattern: "telemetry" },
    response: {
      ok: true,
      matches: [{
        file: "app.config.json",
        line: 3,
        text: '  "telemetry": true',
      }],
    },
  },
  fs_patch: {
    title: "Atomic find-and-replace patch",
    request: {
      path: "app.config.json",
      edits: [{ old: '"ocean"', new: '"violet"' }],
    },
    response: { ok: true, path: "app.config.json", applied: 1, bytes: 50 },
  },
  fs_delete: {
    title: "Delete file from virtual filesystem",
    request: { path: "app.config.json" },
    response: { ok: true, deleted: "app.config.json" },
  },
  clipboard: {
    title: "Store text in named clipboard slot",
    request: {
      op: "set",
      slot: "prompt_draft",
      content: "Build a responsive Kanban board app",
    },
    response: { ok: true, slot: "prompt_draft", bytes: 34, revision: 1 },
  },
  task: {
    title: "Add a task to the durable task board",
    request: {
      op: "add",
      title: "Revamp Tools Tab and add People Chat",
      priority: 1,
    },
    response: { ok: true, task_id: "tsk-001", status: "todo", priority: 1 },
  },
  memory_write: {
    title: "Record durable semantic memory fact",
    request: {
      text: "User prefers Preact components with Tailwind CSS.",
      tags: ["preferences", "frontend"],
      importance: 0.9,
    },
    response: { ok: true, id: "mem-01", importance: 0.9, indexed: true },
  },
  memory_recall: {
    title: "Recall relevant semantic memories",
    request: { query: "What frontend stack does the user prefer?", k: 3 },
    response: {
      ok: true,
      memories: [{
        text: "User prefers Preact components with Tailwind CSS.",
        score: 0.94,
      }],
      count: 1,
    },
  },
  memory_forget: {
    title: "Forget memories by query match",
    request: { query: "outdated stack" },
    response: { ok: true, forgotten: 0 },
  },
  memory_graph: {
    title: "Inspect memory entity knowledge graph",
    request: { limit: 10 },
    response: {
      ok: true,
      nodes: 4,
      edges: 6,
      entities: ["User", "Preact", "Tailwind CSS"],
    },
  },
  rag_index: {
    title: "Index document into RAG collection",
    request: {
      collection: "default",
      docs: [{
        id: "guide",
        source: "readme.md",
        text:
          "The ASCK tool plane executes built-ins with self-repair ladders.",
      }],
    },
    response: { ok: true, collection: "default", indexed: 1, total_chunks: 1 },
  },
  rag_search: {
    title: "Hybrid vector and BM25 RAG search",
    request: {
      collection: "default",
      query: "repair ladders in tool plane",
      k: 3,
    },
    response: {
      ok: true,
      hits: [{
        id: "guide",
        score: 0.91,
        text:
          "The ASCK tool plane executes built-ins with self-repair ladders.",
      }],
    },
  },
  rag_collections: {
    title: "List available RAG collections",
    request: { collection: "default" },
    response: {
      ok: true,
      collections: ["default"],
      stats: { default: { chunks: 1 } },
    },
  },
  embed: {
    title: "Generate dense semantic embedding vector",
    request: { text: "Bayesian optimal stopping and lane scoring" },
    response: {
      ok: true,
      dimensions: 128,
      vector: [0.038, -0.092, 0.141, -0.021],
    },
  },
  router_capabilities: {
    title: "Inspect router engine capabilities",
    request: {},
    response: {
      ok: true,
      engine: "kono-router v6",
      kernel: "asck-t-v2",
      models: 140,
      endpoints: 102,
    },
  },
  router_catalog: {
    title: "Inspect model catalog by mode",
    request: { mode: "tools", limit: 5 },
    response: {
      ok: true,
      mode: "tools",
      lane: "free:tools",
      count: 5,
      candidates: ["qwen-2.5-coder-32b", "llama-3.3-70b"],
    },
  },
  router_health: {
    title: "Router health and subsystem telemetry",
    request: { section: "tool_plane" },
    response: {
      ok: true,
      status: "healthy",
      tool_plane: "asck-t-v2",
      agent_loop: true,
    },
  },
  router_models: {
    title: "Filter registered model catalog",
    request: { filter: "free:", limit: 5 },
    response: {
      ok: true,
      returned: 5,
      total: 140,
      data: [{ id: "free:fast" }, { id: "free:smart" }, { id: "free:code" }],
    },
  },
  router_endpoints: {
    title: "List configured upstream endpoints",
    request: { limit: 5 },
    response: {
      ok: true,
      count: 5,
      endpoints: [{ name: "Pollinations", status: "ok" }],
    },
  },
  router_lane: {
    title: "Predict optimal lane for prompt",
    request: {
      prompt: "write a python function to compute fibonacci",
      with_tools: false,
    },
    response: {
      ok: true,
      lane: "free:code",
      confidence: 0.92,
      suggested_model: "qwen-2.5-coder-32b",
    },
  },
  router_trace: {
    title: "Inspect recent routing traces",
    request: { limit: 5 },
    response: {
      ok: true,
      returned: 5,
      traces: [{ id: "tr-01", model: "free:fast", outcome: "won", ms: 420 }],
    },
  },
};

const pct = (
  v,
) => (v === null || v === undefined ? "\u2014" : `${(v * 100).toFixed(1)}%`);
