/** Feature catalog + rule/lexical/call-graph assignment of symbols, files, routes, and tests. */
import type { CodeIndexData, FeatureRecord, FileRecord, SymbolRecord, TestCaseRecord } from "./types.ts";

export interface FeatureRule {
  id: string;
  title: string;
  summary: string;
  files?: RegExp;
  sections?: RegExp;
  symbols?: RegExp;
  keywords: string[];
  entryPoints?: string[];
}

export const FEATURE_RULES: FeatureRule[] = [
  {
    id: "chat-completions", title: "Chat Completions & Streaming",
    summary: "OpenAI-compatible POST /v1/chat/completions (buffered JSON and SSE), message normalisation, idle keepalives, dashboard chat thread, composer, attachments and parallel model judging.",
    files: /^routes\/chat(?:\/[\w-]+)?\.ts$|^ui\/chat(?:-[\w]+)?\.js$/,
    sections: /chat persistence|rendering|completion|parallel runs|composer|attachments|request normalisation/i,
    symbols: /^(?:registerChat|complete|paint|msgEl|renderThread|parFetch|judgeParAnswers|idleBuffered|saveConv|restoreConvFromServer|answerToolCalls|attempt|wireHistory)$/,
    keywords: ["chat", "completion", "stream", "sse", "message", "conversation", "delta", "chunk", "composer", "parallel", "judge", "attachment", "keepalive"],
    entryPoints: ["POST /v1/chat/completions", "ui: complete()", "ui: renderThread()"],
  },
  {
    id: "wire-hygiene", title: "Wire Hygiene, Poison Guards & Degraded Notices",
    summary: "Rejects proxy HTML pages, raw HTTP header dumps, failure envelopes and low-entropy collapses before commit and mid-stream; sanitises upstream errors and keeps degraded status notices out of model history.",
    files: /^engine\/dispatch\/wire\.ts$|^routes\/dispatch\/degraded\.ts$/,
    symbols: /(?:verifyCleanText|detectWireBlob|stripCodeForWireCheck|sanitizeUpstreamError|computeShannonEntropy|POISON|degradationMessage|degradedSse|degradedCompletion|degradedMeta|isHtmlResponse|hasRawHttpHeaders|cleanErrorText|isRouterStatusMsg|wireHistory|unresolvedDocStart)/,
    keywords: ["poison", "html", "doctype", "header", "entropy", "degraded", "sanitize", "sanitise", "softblock", "wire", "blob", "cloudflare", "captcha", "dompurify", "forbid"],
  },
  {
    id: "upstream-dispatch", title: "Upstream Dispatch & Adaptive Protocol Negotiation",
    summary: "TTFT racing, hedged upstream opens, self-sniffing SSE/JSON/plain-text delta decoding, <think> reasoning refinement, text tool-call lifting and adaptive wire-protocol rungs.",
    files: /^engine\/dispatch(?:\/[\w-]+)?\.ts$|^routes\/dispatch\/hedge\.ts$/,
    symbols: /^(?:openUpstream|openUpstreamAdaptive|collectUpstream|parseDeltas|extractJsonDelta|sseLineDelta|refineDeltas|liftTextToolCalls|isNegotiableFailure|firstString|mergeToolCalls|hedgedOpen|dispatch)$/,
    keywords: ["upstream", "ttft", "hedge", "rung", "negotiat", "delta", "event-stream", "reasoning", "think", "race", "collect", "salvage"],
    entryPoints: ["openUpstreamAdaptive()", "collectUpstream()"],
  },
  {
    id: "routing-mesh", title: "Keyless Provider Mesh, Registry & Ranking",
    summary: "Native keyless providers plus services.json discovery, L1 catalog hydration/sync, capability profiling, Pareto/Thompson candidate scoring, provider breakers, canary and resurrection probes.",
    files: /^engine\/providers(?:\/[\w-]+)?\.ts$|^engine\/(?:registry|ranking|capabilities)\.ts$|^catalog-sync\.ts$/,
    sections: /auto-discovery|thompson|intent auto-classifier|pareto/i,
    symbols: /^(?:getRankedCandidates|allSweepCandidates|scoreRecord|analyzeModelCapabilities|loadServiceJsonRegistry|serviceJsonProviders|ensureCatalogSynced|hydrateL1Cache|runCanaryProbeOnTopCandidates|resurrectDeadProviders|providerModelHints|classifyPromptIntent|classifyTask)$/,
    keywords: ["provider", "endpoint", "registry", "candidate", "rank", "breaker", "canary", "resurrect", "catalog", "capability", "tuple", "sweep", "lane", "model"],
    entryPoints: ["GET /v1/models"],
  },
  {
    id: "learning-kernel", title: "ASCK Learning Kernel, Bandits & Lessons",
    summary: "Epistemic Thompson sampling, Beta-Bernoulli and Kalman posteriors, contextual arms, reward finalisation, failure-signature lessons, math/JSON verifiers and explicit feedback.",
    files: /^(?:learning(?:\/[\w-]+)?\.ts|math(?:\/[\w-]+)?\.ts|engine\/learning\.ts|routes\/feedback\.ts|routes\/chat-learning\.ts)$/,
    symbols: /(?:thompson|posterior|kalman|wilson|reward|lesson|verifier|finalizeLearning|recordTupleSuccess|recordTupleFailure|writeLesson|learnToolVerdict|toolVerdictLessons|registerLearning)/,
    keywords: ["learning", "bandit", "beta", "kalman", "wilson", "thompson", "posterior", "reward", "lesson", "arm", "decay", "verifier", "feedback", "asck", "ucb", "gumbel"],
    entryPoints: ["POST /v1/feedback", "finalizeLearning()"],
  },
  {
    id: "tool-plane-core", title: "Tool Plane Core: Registry, Repair, Schema & Execution",
    summary: "First-class tool registry, vendor wire projections (OpenAI/Anthropic/Gemini), graded argument-repair ladder, JSON Schema 2020-12 validation/coercion, text tool-call parsing, sandboxed execution, call partitioning and tool skill memory.",
    files: /^(?:tools(?:-[\w]+)?\.ts|tool-plane\/[\w-]+\.ts|tools-schema\.ts|schema\/[\w-]+\.ts|tools-text\.ts|routes\/tools\.ts|ui\/tools(?:-[\w]+)?\.js)$/,
    sections: /argument parsing|tool registry|vendor projections|execution sandbox|skill memory|call partitioning|tools section/i,
    symbols: /^(?:registerTool|unregisterTool|resolveTool|listTools|executeTool|executeToolCalls|validateJson|parseToolArguments|parseTextToolCalls|repairJsonText|partitionToolCalls|toToolSpecs|mergeToolDeclarations|toolPreamble|normalizeToolCalls|observeToolSkill|skillSummary|toolCaps|executeOwnedToolCalls|gradeToolCalls|registerToolsRoutes)$/,
    keywords: ["tool", "schema", "coerce", "repair", "sandbox", "argument", "jsonschema", "function_call", "tool_calls", "preamble", "partition", "verdict", "openai", "anthropic", "gemini"],
    entryPoints: ["POST /v1/tools/execute", "GET /v1/tools", "executeToolCalls()", "validateJson()"],
  },
  {
    id: "toolbox-builtins", title: "Built-in Deterministic Toolbox Namespaces",
    summary: "Dependency-free built-in tools across compute, web/files, memory, RAG, vector search, clipboard, tasks, calculator, JSONPath, editing, project/workspace server tools, static checks, semantic search, store, team and testing.",
    files: /^toolbox\//,
    symbols: /^registerToolbox$/,
    keywords: ["toolbox", "calculate", "web_fetch", "http_request", "fs_write", "fs_read", "fs_patch", "memory_recall", "memory_write", "rag_index", "embed", "vec_", "clipboard", "task_", "jsonpath", "static_check", "app_test", "app_debug", "app_runner"],
  },
  {
    id: "agent-loop", title: "Server-Side Agent Loop, Anti-Stall & Build Gate",
    summary: "Owned multi-round tool execution, late tool-call handling, paused-plan/truncation stall detection with in-place continuation, artifact output budgets, builder profile and static/runtime/test build gate.",
    files: /^engine\/stall(?:\/[\w-]+)?\.ts$|^routes\/dispatch\/(?:guard|verdict)\.ts$|^toolbox\/testing\/gate\.ts$/,
    symbols: /(?:detectStall|nextStallTurn|stallRounds|runGate|buildGate|artifactOutputTokens|builderProfile|gradeToolCalls|executeOwnedToolCalls)/,
    keywords: ["stall", "continuation", "anti-pause", "truncat", "elision", "gate", "builder", "artifact", "round", "kono_continue", "kono_gate", "static_errors", "runtime_errors"],
  },
  {
    id: "agent-protocols", title: "Agent Interop Protocols (MCP, A2A, Responses API)",
    summary: "Adapters over in-process dispatch: Model Context Protocol (/mcp), Agent-to-Agent JSON-RPC/tasks and agent card (/a2a, /.well-known/agent-card.json), and OpenAI Responses API (/v1/responses).",
    files: /^routes\/(?:agent-protocols\.ts|protocols\/[\w-]+\.ts)$/,
    symbols: /^registerAgentProtocols$/,
    keywords: ["mcp", "a2a", "jsonrpc", "agent-card", "responses", "tools/list", "tools/call", "initialize", "tasks/send", "well-known"],
    entryPoints: ["POST /mcp", "POST /a2a", "GET /.well-known/agent-card.json", "POST /v1/responses"],
  },
  {
    id: "agent-orchestration", title: "Host Orchestration & AG-UI Agent Runs",
    summary: "Decompose requests into typed contracts, execute chunk DAGs with memory/ports adapters, track ledger notes, and stream plan → parallel workers → verify → synthesize runs over /v1/agent/run (AG-UI).",
    files: /^host\/|^routes\/agent-run(?:\/[\w-]+)?\.ts$/,
    symbols: /^(?:registerAgentRun|createHostRouter|createMemoryPorts)$/,
    keywords: ["ag-ui", "decompose", "chunk", "synthesize", "ledger", "contract", "worker", "intake", "planner", "orchestrat", "subagent", "agent/run"],
    entryPoints: ["POST /v1/agent/run", "createHostRouter()"],
  },
  {
    id: "agent-compiler", title: "Verified Agent Workflow Compiler",
    summary: "Compiles natural-language workflow goals into typed JSON plans, schedules verified multi-model React/tool rounds, joins consensus and executes through the mesh.",
    files: /^compiler\//,
    symbols: /^(?:compile|planWorkflow|schedulePlan)$/,
    keywords: ["compile", "plan", "schedule", "consensus", "workflow", "dag", "react", "no json plan"],
    entryPoints: ["POST /v1/agent/compile"],
  },
  {
    id: "speciation", title: "Model Speciation & Population Search",
    summary: "Evolves forged-tool variants (harden, specialize, param, LLM rewrite) through probe gauntlets, measured canary promotion/retirement and lineage views, dispatched by per-variant skill posteriors.",
    files: /^engine\/speciation(?:\/[\w-]+)?\.ts$/,
    keywords: ["speciat", "variant", "gauntlet", "canary", "promotion", "retire", "mutation", "lineage", "evolution", "operator", "probe"],
  },
  {
    id: "persistence", title: "Storage Backends & Conversation Persistence",
    summary: "Storage selection (Turso/libSQL external store → Deno KV → in-memory fallback), packed catalog rows, chunked versioned conversation manifests, and session-scoped REST persistence.",
    files: /^(?:state\.ts|kv-store\.ts|routes\/conversations\.ts)$/,
    symbols: /^(?:registerConversations|openStore|createKv)$/,
    keywords: ["kv", "turso", "libsql", "manifest", "chunk", "snapshot", "persist", "storage", "atomic", "versioned", "session", "sqlite", "hrana"],
    entryPoints: ["GET /v1/conversations/current", "PUT /v1/conversations/current", "GET /v1/conversations", "POST /v1/conversations"],
  },
  {
    id: "library-sync", title: "Conversation Library & GitHub Sync",
    summary: "Browser-side snapshot library, restore/fork/export, Project & Sync drawer and GitHub Contents API sync (token stays in the browser).",
    files: /^ui\/library(?:-[\w]+)?\.js$/,
    keywords: ["library", "snapshot", "github", "contents api", "sync", "fork", "restore", "gist", "repo"],
  },
  {
    id: "observability", title: "Tracing, OpenTelemetry, Health & Ops",
    summary: "OpenTelemetry-compatible spans, trace tree persistence and live SSE tail, coverage/ASCK health payload, request history and trace views.",
    files: /^trace\.ts$|^routes\/(?:traces|compile|models)\.ts$|^ui\/(?:traces)\.js$/,
    symbols: /^(?:startTrace|currentSpan|getTrace|listTraces|subscribe|healthPayload|registerTraces|registerCompile|registerModels)$/,
    keywords: ["trace", "span", "opentelemetry", "health", "coverage", "inspector", "telemetry", "lanes", "status", "metrics", "traceparent"],
    entryPoints: ["GET /health", "GET /v1/traces", "GET /v1/traces/:id"],
  },
  {
    id: "pages-security", title: "HTTP Shell, Security Middleware & Static Pages",
    summary: "Hono app assembly, CORS, body-size limits, constant-time admin guard, token-bucket rate limiting, rotating upstream headers, shared utilities and public pages (/pricing, /docs, /admin, /CHANGES.md, /ui/*).",
    files: /^(?:main\.ts|util\.ts|engine\/core\.ts|routes\/pages\.ts)$/,
    sections: /security: constant-time auth|hono http application/i,
    symbols: /^(?:requireAdmin|timingSafeCompare|buildRotatedHeaders|rateLimit|registerPages|errText|logErr|isAdminContext)$/,
    keywords: ["cors", "ratelimit", "rate limit", "admin", "secret", "timing", "pricing", "openapi", "docs", "middleware", "bodylimit", "user-agent", "rotat", "changes.md"],
    entryPoints: ["GET /", "GET /pricing", "GET /docs", "GET /openapi.json", "GET /CHANGES.md"],
  },
  {
    id: "images", title: "Image Generation & Media Studio",
    summary: "Keyless image generation probes, b64_json/url responses, honest still-processing degradation under total image outage, and the Media dashboard view.",
    files: /^routes\/images\.ts$|^ui\/media\.js$/,
    keywords: ["image", "b64_json", "dall-e", "flux", "media", "still-processing", "prompt"],
    entryPoints: ["POST /v1/images/generations"],
  },
  {
    id: "dashboard-shell", title: "Dashboard Shell, Navigation & Settings",
    summary: "Shell markup, markdown/highlight pipeline, view routing, docked drawers and focus/Escape accessibility, theme, connection fallback, validated conversation preferences, model budgets and AI field notches.",
    files: /^ui\/(?:core|ui2|models|preferences|boot)(?:-[\w]+)?\.js$/,
    symbols: /^(?:req|sse|renderMd|postProcessCode|go|trapOverlayTab|askNotch|modelContext|chatTokenBudget|estimatePromptTokens|automaticBudget)$/,
    keywords: ["drawer", "sheet", "dialog", "theme", "focus", "escape", "tablist", "markdown", "purify", "notch", "plugin", "budget", "context_window", "fallback", "router url", "settings", "scrim"],
  },
  {
    id: "workspace-vfs", title: "Workspace VFS Drawer, Editor, Preview & Runner",
    summary: "Durable workspace split pane: file/folder tree, create/rename/move, per-file static analysis, snapshots, live iframe preview host, console bridge, app_runner test execution and workspace watch polling.",
    files: /^ui\/(?:workspace|editor-(?:scan|adorn|rules|actions|project|completion|agentic|refactor))(?:-[\w]+)?\.js$/,
    sections: /durable workspace|file & folder tree|split pane|console|test runner|tree|inspector|editor column|source-code analysis|snapshots|layout|rename \/ move|adornment|smart actions/i,
    keywords: ["workspace", "vfs", "fs_list", "fs_write", "fs_grep", "sbx", "sandbox", "iframe", "srcdoc", "preview", "editor", "snapshot", "rename", "folder", "app_runner", "watch", "transpile", "adornment", "editorconfig", "indent guides", "ruler"],
  },
  {
    id: "workspace-studio", title: "Workspace Studio Kit & App Builder",
    summary: "Mobile/desktop Studio kit: programming-intent auto-open, dock/panel switching, live status, fenced-code harvesting, touch editor with symbol bar/pairs/formatter/find, preview REPL & element inspector, snippets/AI recipes, toolkit catalog and App Builder live sandbox.",
    files: /^ui\/(?:workspace-kit|studio)(?:-[\w]+)?\.js$/,
    sections: /programming intent|auto-open|panel \/ dock|live status|file-type icons|harvest code blocks|file action sheet|touch code editor|preview console repl|snippets & ai recipes|toolkit catalog|event wiring/i,
    symbols: /^(?:wspProgrammingIntent|wspHarvestBlocks|wspFormatCode|kitOnTurnDone|wspKit|launchAppSandbox|sbxAssemble|sbxTranspile)$/,
    keywords: ["studio", "harvest", "builder", "dock", "snippet", "recipe", "formatter", "symbol bar", "repl", "kit", "sandbox", "code-block", "run in sandbox"],
  },
  {
    id: "shared-contracts", title: "Shared Types, Constants & KV Hydrators",
    summary: "Canonical interfaces/types, runtime constants and breaker/cache maps, stale-while-revalidate KV hydrators (L1 catalog, tool skills, learning cells, forged tools, image blocks) and background catalog-sync scheduler extracted from main.ts so engine and routes form an acyclic graph.",
    files: /^(?:types|constants|hydrate|catalog-sync)\.ts$/,
    symbols: /^(?:hydrateL1Cache|hydrateToolSkills|hydrateLearning|hydrateForgedTools|hydrateImageBlocks|learningKappa|ensureCatalogSynced)$/,
    keywords: ["hydrate", "stale-while-revalidate", "breaker", "l1_cache", "shared types", "constants"],
  },
  {
    id: "code-index", title: "Agentic Code Index & Local Embeddings Engine",
    summary: "TypeScript-AST symbol/route/feature extractor, classic-script load-order and SCC cycle analyser, local feature-hashing + BM25 hybrid embeddings, budgeted ≤4 KB LLM slice CLI and generated CODE_INDEX.md.",
    files: /^code-index\//,
    keywords: ["code index", "ast", "embedding", "bm25", "tarjan", "feature", "cosine", "code_index", "symbol"],
    entryPoints: ["deno task index", "deno task idx query <text>", "deno task idx symbol <id>"],
  },
];

const splitWords = (s: string): string[] => s.toLowerCase().replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);

// Keyword lowercase forms are invariant per rule; computing them inside
// the symbol x rule loop cost ~1.3M toLowerCase calls per build (Packet G
// profile). Precompute once — matching semantics are unchanged.
const RULE_KEYWORDS_LOWER = new Map(
  FEATURE_RULES.map((r) => [r.id, r.keywords.map((k) => k.toLowerCase())]),
);

export function assignFeatures(
  files: Record<string, FileRecord>,
  symbols: Record<string, SymbolRecord>,
): { features: Record<string, FeatureRecord>; testCases: TestCaseRecord[] } {
  const weights = new Map<string, Map<string, number>>();
  const reasons = new Map<string, Map<string, string>>();
  const addW = (id: string, feat: string, w: number, why: string) => {
    if (w <= 0) return;
    if (!weights.has(id)) weights.set(id, new Map());
    if (!reasons.has(id)) reasons.set(id, new Map());
    const wm = weights.get(id)!;
    wm.set(feat, Math.min(14, (wm.get(feat) ?? 0) + w));
    if (!reasons.get(id)!.has(feat)) reasons.get(id)!.set(feat, why);
  };

  const fileRuleHits = new Map<string, Set<string>>();
  for (const f of Object.values(files)) {
    if (f.role === "test" || f.generated) continue;
    for (const r of FEATURE_RULES) {
      if (r.files?.test(f.path)) {
        addW(f.path, r.id, 4, "primary module");
        if (!fileRuleHits.has(f.path)) fileRuleHits.set(f.path, new Set());
        fileRuleHits.get(f.path)!.add(r.id);
      }
    }
  }

  for (const s of Object.values(symbols)) {
    if (files[s.file]?.generated) continue;
    const haystack = `${s.name} ${s.doc} ${s.section} ${s.signature} ${s.routes.join(" ")} ${s.tools.join(" ")}`.toLowerCase();
    const words = new Set(splitWords(haystack));
    for (const r of FEATURE_RULES) {
      let w = 0;
      let why = "";
      if (fileRuleHits.get(s.file)?.has(r.id)) { w += 3.5; why = "module"; }
      if (r.sections && s.section && r.sections.test(s.section)) { w += 3; why ||= `section "${s.section}"`; }
      if (r.symbols && r.symbols.test(s.name)) { w += 4.5; why = "symbol rule"; }
      let kw = 0;
      for (const kl of RULE_KEYWORDS_LOWER.get(r.id)!) {
        if (haystack.includes(kl)) kw += words.has(kl) || kl.includes(" ") || kl.includes("_") ? 1.1 : 0.7;
      }
      w += Math.min(3.5, kw);
      if (kw > 0 && !why) why = `keywords (${r.keywords.filter((k, i) => haystack.includes(RULE_KEYWORDS_LOWER.get(r.id)![i])).slice(0, 3).join(", ")})`;
      if (w >= 3.5) addW(s.id, r.id, w, why);
    }
  }

  // One-hop call-graph propagation: unowned helpers inherit their callers'/callees' dominant feature.
  const callerSets = new Map<string, Set<string>>();
  for (const s of Object.values(symbols)) callerSets.set(s.id, new Set(s.callers));
  for (let pass = 0; pass < 2; pass++) {
    for (const s of Object.values(symbols)) {
      if (s.kind === "effect" && s.tests.length === 0) continue;
      const own = weights.get(s.id) ?? new Map<string, number>();
      const ownMax = Math.max(0, ...own.values());
      const decay = ownMax >= 5 ? 0.22 : 0.45;
      for (const otherId of [...s.callers, ...s.calls]) {
        const om = weights.get(otherId);
        if (!om) continue;
        for (const [feat, w] of om) {
          if (w >= 4.5) addW(s.id, feat, w * decay * 0.5, callerSets.get(s.id)!.has(otherId) ? `called by ${symbols[otherId]?.name}` : `calls ${symbols[otherId]?.name}`);
        }
      }
    }
  }

  for (const s of Object.values(symbols)) {
    const wm = weights.get(s.id);
    s.features = wm ? [...wm.entries()].filter(([, w]) => w >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k) : [];
    if (s.routes.length && s.features.length) {
      // Route handlers without a specific protocol feature still surface under chat/ops via keywords; leave as-is.
    }
  }

  // Aggregate symbol weights into file features (beyond explicit file rules).
  for (const f of Object.values(files)) {
    for (const sid of f.symbols) {
      const sym = symbols[sid];
      const primary = sym.features[0];
      if (!primary) continue;
      const w = weights.get(sid)?.get(primary) ?? 0;
      addW(f.path, primary, w * 0.15, `primary feature of ${sym.name}`);
    }
    const wm = weights.get(f.path);
    f.features = wm ? [...wm.entries()].filter(([, w]) => w >= 2.5).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k) : [];
  }

  // Map individual test cases via called symbols, routes and suite imports.
  // Route -> first handler symbol, precomputed: the per-test linear find
  // over all symbols was O(tests x symbols) (Packet G profile).
  const routeHandler = new Map<string, SymbolRecord>();
  for (const h of Object.values(symbols)) {
    if (h.kind !== "route") continue;
    for (const r of h.routes) if (!routeHandler.has(r)) routeHandler.set(r, h);
  }
  const testCases: TestCaseRecord[] = [];
  for (const s of Object.values(symbols)) {
    if (files[s.file]?.role !== "test" || s.tests.length === 0) continue;
    const tw = new Map<string, number>();
    const bump = (feat: string, w: number) => tw.set(feat, (tw.get(feat) ?? 0) + w);
    for (const callee of s.calls) for (const feat of symbols[callee]?.features ?? []) bump(feat, 2);
    for (const r of s.routes) {
      const hit = routeHandler.get(r);
      for (const feat of hit?.features ?? []) bump(feat, 2.5);
    }
    for (const imp of files[s.file].imports) for (const feat of files[imp.from]?.features ?? []) bump(feat, 0.5);
    const nameLower = s.name.toLowerCase();
    for (const r of FEATURE_RULES) {
      const hits = r.keywords.filter((k) => nameLower.includes(k.toLowerCase())).length;
      if (hits) bump(r.id, Math.min(3, hits * 1.2));
      if (r.files?.test(s.file)) bump(r.id, 1);
    }
    for (const feat of s.features) bump(feat, 0.8);
    const feats = [...tw.entries()].filter(([, w]) => w >= 1.5).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
    for (const t of s.tests) {
      const name = t.split(" :: ").slice(1).join(" :: ");
      testCases.push({ name, file: s.file, line: s.startLine, symbolId: s.id, features: feats });
    }
  }

  const features: Record<string, FeatureRecord> = {};
  const allFiles = Object.values(files);
  const allSymbols = Object.values(symbols);
  for (const rule of FEATURE_RULES) {
    const frefs = allFiles
      .filter((f) => !f.generated && f.role !== "test" && (weights.get(f.path)?.get(rule.id) ?? 0) >= 2.5)
      .map((f) => ({
        path: f.path,
        weight: Number((weights.get(f.path)!.get(rule.id)!).toFixed(2)),
        role: fileRuleHits.get(f.path)?.has(rule.id) ? "primary module" : reasons.get(f.path)?.get(rule.id) ?? "supporting symbols",
      }))
      .sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path));
    const syms = allSymbols
      .filter((s) => s.features.includes(rule.id) && (weights.get(s.id)?.get(rule.id) ?? 0) >= 3.5 && files[s.file]?.role !== "test" && !files[s.file]?.generated)
      .sort((a, b) => (weights.get(b.id)?.get(rule.id) ?? 0) - (weights.get(a.id)?.get(rule.id) ?? 0) || a.file.localeCompare(b.file))
      .map((s) => s.id);
    const routes = [...new Set(syms.filter((id) => symbols[id].features[0] === rule.id || (fileRuleHits.get(symbols[id].file)?.has(rule.id) && rule.id !== "chat-completions")).flatMap((id) => symbols[id].routes))].sort();
    const tests = testCases.filter((t) => t.features.includes(rule.id)).map((t) => `${t.file} :: ${t.name}`).sort();
    features[rule.id] = {
      id: rule.id, title: rule.title, summary: rule.summary,
      entryPoints: [...new Set([...(rule.entryPoints ?? []), ...routes.filter((r) => !r.includes("*"))])].slice(0, 12),
      files: frefs, symbols: syms, routes, tests, related: [],
    };
  }

  // Related features via cross-feature call edges.
  const cross = new Map<string, Map<string, number>>();
  for (const s of Object.values(symbols)) {
    const a = s.features[0];
    if (!a) continue;
    for (const c of s.calls) {
      const b = symbols[c]?.features[0];
      if (!b || b === a) continue;
      if (!cross.has(a)) cross.set(a, new Map());
      const m = cross.get(a)!;
      m.set(b, (m.get(b) ?? 0) + 1);
      if (!cross.has(b)) cross.set(b, new Map());
      const mb = cross.get(b)!;
      mb.set(a, (mb.get(a) ?? 0) + 1);
    }
  }
  for (const [id, m] of cross) {
    if (features[id]) features[id].related = [...m.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k]) => k);
  }

  return { features, testCases };
}

export function buildStats(data: Pick<CodeIndexData, "files" | "symbols" | "features" | "routes" | "testCases">): CodeIndexData["stats"] {
  const files = Object.values(data.files).filter((f) => !f.generated);
  const syms = Object.values(data.symbols).filter((s) => !data.files[s.file]?.generated);
  return {
    files: Object.keys(data.files).length,
    sourceFiles: files.length,
    bytes: files.reduce((a, f) => a + f.bytes, 0),
    lines: files.reduce((a, f) => a + f.lines, 0),
    symbols: syms.length,
    callables: syms.filter((s) => ["function", "arrow", "method", "route"].includes(s.kind)).length,
    features: Object.keys(data.features).length,
    routes: data.routes.length,
    tests: data.testCases.length,
    over4096: files.filter((f) => f.bytes > 4096).length,
    over16384: files.filter((f) => f.bytes > 16384).length,
    over80000: files.filter((f) => f.bytes > 80000 && f.role !== "test").length,
  };
}
