/** Split history + call-graph coupling analysis that recommends low-coupling functional split seams. */
import type { CodeIndexData, FileRecord, SymbolRecord } from "./types.ts";

/** Updated whenever a monolith is split so agents can trace pre-split file paths to their new modules. */
export const SPLIT_HISTORY: CodeIndexData["splitHistory"] = [
  { from: "ui/workspace-kit.js (102.0 KB)", into: ["ui/workspace-kit.js", "ui/workspace-kit-status.js", "ui/workspace-kit-harvest.js", "ui/workspace-kit-editor.js", "ui/workspace-kit-recipes.js", "ui/workspace-kit-tools.js", "ui/workspace-kit-wiring.js"], note: "Classic-script bundle split at §1–§12 banners; cross-slice wspKit hooks registered in wiring slice before listeners attach." },
  { from: "ui/workspace.js (98.8 KB)", into: ["ui/workspace.js", "ui/workspace-preview.js", "ui/workspace-prelude.js", "ui/workspace-console.js", "ui/workspace-runner.js", "ui/workspace-editor.js", "ui/workspace-analyze.js", "ui/workspace-layout.js"], note: "Classic-script bundle split at section banners (watch/VFS, preview assembly, sandbox prelude, console, test runner, tree/editor, analysis, layout)." },
  { from: "ui/editor-semantic.js + editor-semantic-dock.js + editor-analysis.js + editor-token.js + editor-worker.js", into: ["ui/editor-scan.js", "ui/editor-adorn.js", "ui/editor-rules.js", "ui/editor-actions.js", "ui/editor.css"], note: "Semantic worker/panel/global-dock stack removed; replaced by local DOM-free scanners (tokenize/bracket/occurrence/eval), overlay adornments + line-number mirror (moved from workspace-editor.js), rules engine, and smart actions extracted from workspace-kit-editor.js." },
  { from: "routes/chat.ts (67.2 KB)", into: ["routes/chat.ts", "routes/chat/state.ts", "routes/chat/idle.ts", "routes/chat/setup.ts", "routes/chat/buffered.ts", "routes/chat/stream.ts"], note: "61.5 KB inline POST /v1/chat/completions handler decomposed into request state, keepalive helpers, setup/ranking/gate, buffered execution and SSE generator." },
  { from: "ui/chat.js (54.5 KB)", into: ["ui/chat.js", "ui/chat-persistence.js", "ui/chat-render.js", "ui/chat-complete.js", "ui/chat-parallel.js", "ui/chat-composer.js"], note: "State/dialogs, persistence & wireHistory, rendering, completion & wire guards, parallel judge, composer & attachments." },
  { from: "tools.ts (51.8 KB)", into: ["tools.ts (barrel)", "tool-plane/helpers.ts", "tool-plane/args.ts", "tool-plane/registry.ts", "tool-plane/projections.ts", "tool-plane/execute.ts", "tool-plane/skills.ts", "tool-plane/partition.ts"], note: "Split at §1–§7 banners; tools.ts re-exports identical public API." },
  { from: "ui/tools.js (46.6 KB)", into: ["ui/tools.js", "ui/tools-examples.js", "ui/tools-workbench.js", "ui/tools-table.js", "ui/tools-dashboard.js"], note: "Curated seeds, example sets, form workbench, registry table & run, tabs & learned-skill dashboard." },
  { from: "ui/studio.js (45.1 KB)", into: ["ui/studio.js", "ui/studio-generate.js", "ui/studio-transpile.js", "ui/studio-debug.js"], note: "Sandbox shell & techniques, generation modes, transpile & multi-file assembly, save/debug/drag-resize." },
  { from: "engine/speciation.ts (43.0 KB)", into: ["engine/speciation.ts (barrel)", "engine/speciation/types.ts", "engine/speciation/store.ts", "engine/speciation/dispatch.ts", "engine/speciation/gauntlet.ts", "engine/speciation/operators.ts", "engine/speciation/select.ts", "engine/speciation/views.ts"], note: "Tool-variant evolution stages." },
  { from: "toolbox/compute.ts (34.8 KB)", into: ["toolbox/compute.ts (barrel)", "toolbox/compute/time.ts", "toolbox/compute/crypto.ts", "toolbox/compute/tools.ts", "toolbox/compute/calculate.ts", "toolbox/compute/data.ts", "toolbox/compute/text.ts", "toolbox/compute/time-tool.ts", "toolbox/compute/crypto-tool.ts"], note: "Time/crypto helpers + one module per tool specification." },
  { from: "ui/core.js (34.1 KB)", into: ["ui/core.js", "ui/core-markdown.js", "ui/core-shell.js", "ui/core-layout.js"], note: "Store/credentials/req & wire guards, markdown/highlight, views & connection, palette/inspector/drag/split." },
  { from: "learning.ts (33.5 KB)", into: ["learning.ts (barrel)", "learning/rng.ts", "learning/context.ts", "learning/reward.ts", "learning/posterior.ts", "learning/thompson.ts", "learning/compute.ts", "learning/lessons.ts", "learning/reporting.ts"], note: "ASCK-L §1–§9 stages." },
  { from: "engine/dispatch.ts (33.1 KB)", into: ["engine/dispatch.ts (barrel)", "engine/dispatch/skills.ts", "engine/dispatch/wire.ts", "engine/dispatch/sse.ts", "engine/dispatch/upstream.ts", "engine/dispatch/normalize.ts"], note: "Tool-skill bridge, wire hygiene/poison guards, SSE/think/tool-lift parsing, upstream open/collect, message normalisation & traced tools." },
  { from: "routes/agent-protocols.ts (31.1 KB)", into: ["routes/agent-protocols.ts (barrel)", "routes/protocols/shared.ts", "routes/protocols/mcp.ts", "routes/protocols/a2a.ts", "routes/protocols/responses.ts"], note: "Shared JSON-RPC dispatch + MCP + A2A + OpenAI Responses adapters." },
  { from: "engine/mesh.ts (30.5 KB)", into: ["engine/mesh.ts (barrel)", "engine/mesh/forged.ts", "engine/mesh/subagent.ts", "engine/mesh/tools.ts", "engine/mesh/status.ts"], note: "Forged tools, subagent runner, mesh meta-tools, health/model/image projections." },
  { from: "main.ts (29.4 KB)", into: ["main.ts", "types.ts", "constants.ts", "hydrate.ts", "catalog-sync.ts", "engine/registry.ts (services loader)", "engine/providers/catalog-rows.ts"], note: "Removed 88 dead imports; extracted leaf contracts/hydrators/sync so the 19-module runtime SCC collapses to zero import cycles." },
  { from: "engine/providers.ts (29.4 KB)", into: ["engine/providers.ts (barrel)", "engine/providers/catalog.ts", "engine/providers/catalog-rows.ts", "engine/providers/sync.ts", "engine/providers/candidates.ts", "engine/providers/images.ts"], note: "Provider list, KV catalog rows, sync/migration, candidate ranking & probes, image catalog." },
  { from: "toolbox/web.ts (28.5 KB)", into: ["toolbox/web.ts (barrel)", "toolbox/web/ssrf.ts", "toolbox/web/fetch.ts", "toolbox/web/extract.ts", "toolbox/web/search.ts", "toolbox/web/tools.ts"], note: "SSRF guard, fetcher, readable extraction, keyless search, tool specs." },
  { from: "toolbox/files.ts (27.6 KB)", into: ["toolbox/files.ts (barrel)", "toolbox/files/store.ts", "toolbox/files/tools.ts"], note: "Workspace file store/hunks/diff + fs_* tool specs." },
  { from: "ui/library.js (26.2 KB)", into: ["ui/library.js", "ui/library-intel.js", "ui/library-forge.js"], note: "Library/GitHub sync, workspace intelligence, tool forge." },
  { from: "ui/ui2.js (25.6 KB)", into: ["ui/ui2.js", "ui/ui2-nav.js", "ui/ui2-notches.js"], note: "Theme/overlays, nav/brand/tables/keyboard, panel & AI field notches." },
  { from: "host/execute.ts (24.8 KB)", into: ["host/execute.ts (barrel)", "host/execute/refs.ts", "host/execute/plan.ts"], note: "Ref substitution/semaphore/chunking + executePlan DAG runner." },
  { from: "routes/chat-dispatch.ts (24.7 KB)", into: ["routes/chat-dispatch.ts (barrel)", "routes/dispatch/hedge.ts", "routes/dispatch/guard.ts", "routes/dispatch/verdict.ts", "routes/dispatch/degraded.ts"], note: "Hedged first-token dispatch, identical-call guard & owned tool execution, verdict grading, degraded responses." },
  { from: "tools-schema.ts (24.7 KB)", into: ["tools-schema.ts (barrel)", "schema/helpers.ts", "schema/repair.ts", "schema/validate.ts"], note: "Schema helpers, repair/coercion core, public validateJson entry." },
  { from: "toolbox/check.ts (20.6 KB)", into: ["toolbox/check.ts (barrel)", "toolbox/check/syntax.ts", "toolbox/check/project.ts"], note: "Syntax/CSS/JSON/module parsers + cross-file checkProject." },
  { from: "toolbox/memory.ts (20.3 KB)", into: ["toolbox/memory.ts (barrel)", "toolbox/memory/rank.ts", "toolbox/memory/tools.ts"], note: "Memory ranking/consolidation + memory_* tool specs." },
  { from: "ui/community.js (18.4 KB)", into: ["ui/community.js", "ui/community-tabs.js"], note: "Rooms/posts/chat + community tabs." },
  { from: "routes/agent-run.ts (18.1 KB)", into: ["routes/agent-run.ts (barrel)", "routes/agent-run/internal.ts", "routes/agent-run/route.ts"], note: "Internal chat call & plan/verdict parsers + executeRun & AG-UI route." },
  { from: "engine/stall.ts (17.6 KB)", into: ["engine/stall.ts (barrel)", "engine/stall/signals.ts", "engine/stall/detect.ts", "engine/stall/turns.ts"], note: "Stall signals, detectStall, continuation turn construction." },
  { from: "ui/catalog.js (17.6 KB)", into: ["ui/catalog.js", "ui/catalog-harvester.js"], note: "Model catalog & budgets + browser verification harvester." },
  { from: "toolbox/testing.ts (17.1 KB)", into: ["toolbox/testing.ts (barrel)", "toolbox/testing/cases.ts", "toolbox/testing/tools.ts", "toolbox/testing/gate.ts"], note: "Test case parsing/summary, app_test/app_runner tools, buildGate." },
  { from: "math.ts (16.7 KB)", into: ["math.ts (barrel)", "math/stats.ts", "math/bandit.ts"], note: "Distributions/Kalman/hedge survival + bandit posteriors & model similarity." },
];

export interface SectionCluster {
  section: string;
  bytes: number;
  symbols: string[];
  sharedState: string[];   // top-level const/let bindings read across cluster boundaries
  inbound: number;         // call edges from other clusters in the same file
  outbound: number;        // call edges to other clusters in the same file
  externalConsumers: Array<{ file: string; symbols: string[] }>; // other files importing/using these symbols
}

export interface SplitAdvice {
  file: string;
  bytes: number;
  lines: number;
  priority: "over-valtown-80k" | "over-32k" | "over-16k";
  reason: string;
  clusters: SectionCluster[];
}

export function analyzeSplitCandidate(file: FileRecord, data: CodeIndexData): SplitAdvice {
  const syms = file.symbols.map((id) => data.symbols[id]).filter((s): s is SymbolRecord => Boolean(s));
  const groups = new Map<string, SymbolRecord[]>();
  for (const s of syms) {
    const key = s.section || "(preamble / unsectioned)";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s);
  }
  const owner = new Map<string, string>();
  for (const [sec, list] of groups) for (const s of list) owner.set(s.id, sec);

  // Top-level value bindings (const/let) that functions capture across clusters.
  const bindingCluster = new Map<string, string>();
  for (const s of syms) {
    if ((s.kind === "const" || s.kind === "let" || s.kind === "class") && s.scope !== "member" && s.scope !== "nested") {
      bindingCluster.set(s.name, s.section || "(preamble / unsectioned)");
    }
  }

  const externalBySymbol = new Map<string, Set<string>>();
  for (const other of Object.values(data.symbols)) {
    if (other.file === file.path || data.files[other.file]?.generated) continue;
    for (const c of other.calls) if (owner.has(c)) {
      if (!externalBySymbol.has(c)) externalBySymbol.set(c, new Set());
      externalBySymbol.get(c)!.add(other.file);
    }
  }

  const clusters: SectionCluster[] = [];
  for (const [section, list] of groups) {
    let inbound = 0, outbound = 0;
    const shared = new Set<string>();
    const ext = new Map<string, Set<string>>();
    for (const s of list) {
      for (const c of s.calls) {
        const target = owner.get(c);
        if (target && target !== section) outbound++;
      }
      for (const caller of s.callers) {
        const src = owner.get(caller);
        if (src && src !== section) inbound++;
      }
      for (const ref of s.captureRefs) {
        const bc = bindingCluster.get(ref.name);
        if (bc && bc !== section) shared.add(`${ref.name} (from "${bc}")`);
      }
      for (const f of externalBySymbol.get(s.id) ?? []) {
        if (!ext.has(f)) ext.set(f, new Set());
        ext.get(f)!.add(s.name);
      }
    }
    clusters.push({
      section,
      bytes: list.reduce((a, s) => a + s.bytes, 0),
      symbols: list.map((s) => s.name),
      sharedState: [...shared].sort(),
      inbound,
      outbound,
      externalConsumers: [...ext.entries()].map(([f, names]) => ({ file: f, symbols: [...names].sort() })).sort((a, b) => a.file.localeCompare(b.file)),
    });
  }
  clusters.sort((a, b) => b.bytes - a.bytes);

  const callableBytes = syms.reduce((a, s) => a + s.bytes, 0);
  const biggestClosure = Math.max(0, ...syms.map((s) => s.bytes));
  const priority: SplitAdvice["priority"] = file.bytes > 80_000 ? "over-valtown-80k" : file.bytes > 32_768 ? "over-32k" : "over-16k";
  const reason = biggestClosure > 24_000
    ? `Largest single closure is ${biggestClosure} B — extract pure helpers around it rather than cutting the closure itself (callable code ${callableBytes} B).`
    : `Top-level symbols total ${callableBytes} B; largest closure ${biggestClosure} B. Lowest-coupling clusters have few inbound/outbound internal edges and no shared mutable state.`;
  return { file: file.path, bytes: file.bytes, lines: file.lines, priority, reason, clusters };
}

export function recommendSplits(data: CodeIndexData, threshold = 16_384): SplitAdvice[] {
  return Object.values(data.files)
    .filter((f) => !f.generated && f.bytes > threshold && f.role !== "test" && f.role !== "index-tool")
    .sort((a, b) => b.bytes - a.bytes)
    .map((f) => analyzeSplitCandidate(f, data));
}
