// Project-level checking and live debugging for the workspace app.
//
//   ws_check   static diagnostics for every file (syntax, imports, exports,
//              HTML references, JSON, CSS) — what will fail before it runs.
//   app_report the browser preview posts what actually happened when it ran
//              the app (uncaught errors, rejections, console.error, failed
//              loads), stamped with the workspace sig it was built from.
//   app_debug  both views at once, each runtime error located in a workspace
//              file with the surrounding lines, and whether the runtime view
//              is current; wait_ms blocks until the preview has run the
//              current files.

import { store } from "./store.ts";
import { checkCandidate } from "./check/candidate.ts";
import { parsePixels, pixelView } from "./pixels.ts";
import type { PixelReport } from "./pixels.ts";
import { text, truncate } from "./util.ts";
import { checkProject, detectEntry, type Diagnostic, excerpt } from "./check.ts";
import { allManifests, type Manifest, readAll, workspaceSig } from "./files.ts";
import { latestTests, runnerAlive, runnerHeartbeatFresh } from "./testing/cases.ts";
import { waitForRuntimeReport } from "./testing/probe.ts";
import { modernAudit } from "./testing/modern.ts";
import type { Json, ToolCaps, ToolSpec } from "./types.ts";

type S = ReturnType<typeof store>;
const MAX_CHECK_BYTES = 512 * 1024;

export interface RuntimeIssue { message: string; path?: string; line?: number; col?: number; kind?: string; stack?: string; count?: number }
export interface RuntimeConsoleEntry extends RuntimeIssue { level: "log" | "info" | "warn" | "error" }
export interface VisualReport { verdict: "ok" | "blank-black" | "blank-white" | "blank" | "unknown"; visible_elements: number; text_chars: number; media: number; canvas_painted: number; canvas_unknown: number; colors: string[] }
export const visualBlank = (v?: VisualReport) => Boolean(v && v.verdict.startsWith("blank"));
export function parseVisual(input: unknown): VisualReport | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const r = input as Record<string, unknown>;
  if (!["ok", "blank-black", "blank-white", "blank", "unknown"].includes(String(r.verdict))) return undefined;
  const n = (v: unknown) => Math.max(0, Math.min(1_000_000, Math.floor(Number(v) || 0)));
  return {
    verdict: r.verdict as VisualReport["verdict"],
    visible_elements: n(r.visible_elements), text_chars: n(r.text_chars), media: n(r.media),
    canvas_painted: n(r.canvas_painted), canvas_unknown: n(r.canvas_unknown),
    colors: (Array.isArray(r.colors) ? r.colors : []).filter((c): c is string => typeof c === "string" && /^\d{1,3},\d{1,3},\d{1,3}$/.test(c)).slice(0, 12),
  };
}
export interface RuntimeReport { pixels?: PixelReport; visual?: VisualReport; sig: string; at: number; page: string; entry: string; errors: RuntimeIssue[]; warnings: RuntimeIssue[]; logs: number; console?: RuntimeConsoleEntry[]; ms?: number }

async function loadFiles(s: S, all: Manifest[]): Promise<Map<string, string | null>> {
  const files = new Map<string, string | null>();
  await Promise.all(all.map(async (m) => {
    files.set(m.path, m.binary || m.bytes > MAX_CHECK_BYTES ? null : text(await readAll(s, m)));
  }));
  return files;
}

const issue = (raw: unknown): RuntimeIssue | null => {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Json;
  // Shader rows carry `file(line): msg` plus source context lines: keep them whole.
  const message = truncate(String(r.message ?? r.text ?? ""), r.kind === "shader" ? 1200 : 600);
  if (!message) return null;
  const out: RuntimeIssue = { message };
  if (typeof r.path === "string" && r.path) out.path = r.path.slice(0, 300);
  if (Number.isFinite(Number(r.line)) && Number(r.line) > 0) out.line = Math.floor(Number(r.line));
  if (Number.isFinite(Number(r.col)) && Number(r.col) > 0) out.col = Math.floor(Number(r.col));
  if (typeof r.kind === "string") out.kind = r.kind.slice(0, 40);
  if (typeof r.stack === "string" && r.stack) out.stack = truncate(r.stack, 1200);
  if (Number(r.count) > 1) out.count = Math.floor(Number(r.count));
  return out;
};

const consoleEntry = (raw: unknown): RuntimeConsoleEntry | null => {
  const entry = issue(raw);
  if (!entry || !raw || typeof raw !== "object") return null;
  const level = String((raw as Json).level ?? "log");
  const validLevel = ["log", "info", "warn", "error"].includes(level) ? level as RuntimeConsoleEntry["level"] : "log";
  const { stack: _stack, ...compact } = entry;
  return { ...compact, level: validLevel };
};

async function located(s: S, issues: RuntimeIssue[], all: Manifest[]): Promise<Json[]> {
  const byPath = new Map(all.map((m) => [m.path, m]));
  const cache = new Map<string, string>();
  const out: Json[] = [];
  for (const i of issues) {
    const m = i.path ? byPath.get(i.path) : undefined;
    let ex: string | undefined;
    if (m && !m.binary) {
      if (!cache.has(m.path)) cache.set(m.path, text(await readAll(s, m)));
      const body = cache.get(m.path)!;
      if (i.line) ex = excerpt(body, i.line, 2);
      else if (i.kind === "resource") {
        const lines = body.split("\n");
        const imports = lines.map((line, n) => ({ line, n: n + 1 })).filter((x) => /(?:^|\s)(?:import|export)\b|\bimport\s*\(/.test(x.line)).slice(0, 8);
        if (imports.length) ex = imports.map((x) => ` ${x.n}| ${x.line.length > 200 ? x.line.slice(0, 199) + "…" : x.line}`).join("\n");
      }
    }
    out.push({ ...i, ...(ex ? { excerpt: ex } : {}), ...(i.stack && ex ? { stack: undefined } : {}) });
  }
  return out;
}

const compact = (d: Diagnostic, files: Map<string, string | null>): Json => {
  const body = files.get(d.path);
  return { path: d.path, line: d.line, col: d.col, severity: d.severity, source: d.source, message: d.message, ...(body ? { excerpt: excerpt(body, d.line, 1) } : {}) };
};

async function runCheck(s: S, all: Manifest[], opts: { entry?: string; prefix?: string; limit?: number }) {
  const files = await loadFiles(s, all);
  const res = await checkProject(files, { entry: opts.entry, semantic: true, only: opts.prefix ? (p) => p === opts.prefix || p.startsWith(opts.prefix + "/") : undefined });
  const errors = res.diagnostics.filter((d) => d.severity === "error");
  const limit = opts.limit ?? 60;
  const modern = modernAudit(files);
  return {
    ...(modern.applicable ? { modern: { score: modern.score, passed: modern.passed, total: modern.total, signoff: modern.findings.length === 0, findings: modern.findings, advisories: modern.advisories } } : {}),
    entry: res.entry,
    files_checked: res.files_checked,
    errors: errors.length,
    warnings: res.diagnostics.length - errors.length,
    packages: res.packages,
    ...(res.unchecked.length ? { unchecked: res.unchecked } : {}),
    ...(res.semantic ? { semantic: res.semantic } : {}),
    diagnostics: res.diagnostics.slice(0, limit).map((d) => compact(d, files)),
    truncated: res.diagnostics.length > limit,
  };
}

export async function workspaceSigFor(caps: ToolCaps): Promise<string> {
  return await workspaceSig(store(caps));
}

export async function latestReport(s: S): Promise<RuntimeReport | null> {
  return await s.get<RuntimeReport>(["app", "runtime"]);
}

/** A compact description of the workspace for the system prompt: what exists,
 *  what runs, and what is currently broken. Null when the workspace is empty. */
export async function workspaceBrief(caps: ToolCaps, opts: { maxFiles?: number } = {}): Promise<string | null> {
  const s = store(caps);
  const all = (await allManifests(s)).filter((m) => !/(^|\/)\.gitkeep$/.test(m.path));
  if (!all.length) return null;
  const sig = await workspaceSig(s, all);
  const max = opts.maxFiles ?? 80;
  const entry = detectEntry(all.map((m) => m.path));
  const tree = all.slice(0, max).map((m) => `${m.path}${m.binary ? ` (${m.bytes} B binary)` : ` (${m.lines} lines)`}`);
  const lines = [
    `Workspace (${all.length} file${all.length === 1 ? "" : "s"}; preview entry: ${entry || "none"}):`,
    ...tree.map((t) => "  " + t),
    ...(all.length > max ? [`  … ${all.length - max} more (fs_list to see them)`] : []),
  ];
  const r = await latestReport(s);
  if (r) {
    const age = Math.round((Date.now() - r.at) / 1000);
    const state = r.sig === sig ? "current files" : "an older version of the files";
    if (r.errors.length) {
      lines.push(`Live preview of ${r.page} (${state}, ${age}s ago) reported ${r.errors.length} error${r.errors.length === 1 ? "" : "s"}:`);
      for (const e of r.errors.slice(0, 6)) lines.push(`  - ${e.path ? `${e.path}${e.line ? `:${e.line}${e.col ? `:${e.col}` : ""}` : ""} ` : ""}${truncate(e.message, e.kind === "shader" ? 700 : 200)}`);
    } else {
      lines.push(`Live preview of ${r.page} (${state}, ${age}s ago) ran without errors.`);
    }
  }
  const t = await s.get<{ sig: string; at: number; passed: number; failed: number; failures: string[] }>(["app", "tests"]);
  if (t) {
    const state = t.sig === sig ? "current files" : "an older version of the files";
    lines.push(`Last app_test run (${state}, ${Math.round((Date.now() - t.at) / 1000)}s ago): ${t.passed} passed, ${t.failed} failed${t.failures.length ? ` — ${t.failures.slice(0, 3).join("; ")}` : ""}.`);
  }
  return lines.join("\n");
}

export const projectTools: ToolSpec[] = [
  {
    name: "ws_check",
    kind: "files",
    observes: true,
    unchangedArgs: (args) => ({ candidate: args.candidate, path: args.path, entry: args.entry }),
    aliases: ["check_project", "lint", "typecheck", "check_workspace", "ws_lint"],
    timeoutMs: 30_000,
    description:
      "Statically check the workspace project the way the browser preview will load it: JS/TS/JSX syntax (with line:col), unresolvable or non-module imports, imported names a file does not export, missing default exports, Node built-ins, HTML src/href to missing files, inline <script>/<style> errors, JSON and CSS errors, plus semantic bugs found by the TypeScript checker over JS and TS — assignment to a const, misspelled names and properties (with did-you-mean suggestions), undeclared identifiers, redeclarations, use before declaration, non-callable calls, wrong argument counts (and type errors in .ts/.tsx, as warnings). Each diagnostic has the surrounding lines. Run it after a set of edits; fix errors and actionable warnings, and explain any intentional server-only or external-dependency warning rather than silently ignoring it. Also returns the Dec 2026 modern-standards sign-off audit (modern.score/findings): non-erroring is not complete — fix every modern finding before claiming a generated app done.",
    parameters: {
      type: "object",
      properties: {
        candidate: { type: "object", description: "Dry-run a replacement without writing any files.", properties: { path: { type: "string" }, content: { type: "string", description: "Replacement source, at most 16,000 characters; longer inputs are rejected, never truncated." }, expect_sha256: { type: "string" } }, required: ["path", "content", "expect_sha256"], additionalProperties: false },
        path: { type: "string", default: "", description: "Only report on files under this directory (resolution still sees the whole workspace)." },
        entry: { type: "string", description: "Entry point to report as the one the preview runs." },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 60 },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      if (args.candidate !== undefined) return checkCandidate(s, args.candidate);
      const all = (await allManifests(s)).filter((m) => !/(^|\/)\.gitkeep$/.test(m.path));
      if (!all.length) return { ok: true, files_checked: 0, errors: 0, warnings: 0, diagnostics: [], message: "workspace is empty" };
      const res = await runCheck(s, all, { entry: typeof args.entry === "string" ? args.entry : undefined, prefix: String(args.path ?? "").replace(/^\/+|\/+$/g, "") || undefined, limit: Number(args.limit ?? 60) });
      return { ok: res.errors === 0, sig: await workspaceSig(s, all), ...res };
    },
  },
  {
    name: "app_report",
    kind: "files",
    admin: true,
    timeoutMs: 6_000,
    description: "Record what the browser preview observed while running the workspace app (internal: posted by the workspace UI after each build).",
    parameters: {
      type: "object",
      properties: {
        sig: { type: "string" },
        page: { type: "string" },
        entry: { type: "string" },
        errors: { type: "array", items: { type: "object" } },
        warnings: { type: "array", items: { type: "object" } },
        logs: { type: "integer", minimum: 0 },
        console: { type: "array", items: { type: "object" }, description: "Recent structured console.log/info/warn/error entries from the preview; bounded diagnostic context, not a full console export." },
        pixels: { type: "object", description: "Bounded sampled image RGBA pixels with source, coordinates, dimensions, page, signature and sample time; never CSS color guesses." },
        visual: { type: "object", description: "Rendered-output verdict from inside the preview frame: ok / blank-black / blank-white / blank / unknown, with visible element/text/media/canvas counts and sampled colors." },
        ms: { type: "number", minimum: 0 },
      },
      required: ["sig", "page"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const list = (v: unknown) => (Array.isArray(v) ? v : []).map(issue).filter((x): x is RuntimeIssue => x !== null).slice(0, 40);
      const consoleLines = (Array.isArray(args.console) ? args.console : []).map(consoleEntry).filter((x): x is RuntimeConsoleEntry => x !== null).slice(-20);
      const report: RuntimeReport = {
        sig: String(args.sig).slice(0, 64),
        at: Date.now(),
        page: String(args.page).slice(0, 300),
        entry: String(args.entry ?? args.page).slice(0, 300),
        errors: list(args.errors),
        warnings: list(args.warnings),
        logs: Math.max(0, Math.floor(Number(args.logs ?? 0))),
        console: consoleLines,
        pixels: parsePixels(args.pixels),
        visual: parseVisual(args.visual),
        ...(Number.isFinite(Number(args.ms)) ? { ms: Math.round(Number(args.ms)) } : {}),
      };
      await s.put(["app", "runtime"], report, 86_400_000);
      return { stored: true, errors: report.errors.length, warnings: report.warnings.length, console: report.console?.length ?? 0 };
    },
  },
  {
    name: "app_debug",
    kind: "files",
    observes: true,
    // Settled once the current files were actually run (or no runner
    // exists to run them); a stale/unverified report may re-run a bounded
    // number of times to collect the live run, then replays.
    observesSettled: (result) => {
      const r = result as { runtime_verified?: unknown; runtime?: { status?: unknown } } | null;
      return r?.runtime_verified === true || r?.runtime?.status === "none" || r?.runtime === undefined;
    },
    unchangedArgs: (args) => ({ static: args.static }),
    aliases: ["debug_app", "app_errors", "preview_errors", "run_app", "test_app"],
    timeoutMs: 20_000,
    description:
      "Debug the workspace app: static diagnostics (as ws_check) plus what the live browser runner observed — uncaught exceptions, promise rejections, console output and failed loads — with source locations and code excerpts. Includes pixel RGBA/hex samples (corners, center, edge midpoints, quarter points and configured coordinates) when a user-authorized capture or image was reported; unavailable/stale/unverified provenance is explicit. Includes a bounded recent console log (not just a line count) and the latest app_test result with current/stale status and failure details; a current failing test makes ok false. Asks the connected dashboard browser to build and run current files even when its preview is hidden. runtime.status says current, stale/unverified, or none (no runner). By default waits up to 5 s for a fresh report; pass wait_ms: 0 to skip waiting.",
    parameters: {
      type: "object",
      properties: {
        wait_ms: { type: "integer", minimum: 0, maximum: 15000, default: 5000, description: "Wait up to this long for the browser runner to build and report the current files (0 = request a probe without waiting)." },
        static: { type: "boolean", default: true, description: "Include static diagnostics." },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      let all = (await allManifests(s)).filter((m) => !/(^|\/)\.gitkeep$/.test(m.path));
      if (!all.length) return { ok: true, pixels: pixelView(undefined, ""), message: "workspace is empty — write the app's files first" };
      let sig = await workspaceSig(s, all);
      const readSig = async () => {
        all = (await allManifests(s)).filter((m) => !/(^|\/)\.gitkeep$/.test(m.path));
        sig = all.length ? await workspaceSig(s, all) : "";
        return sig;
      };
      const wait = Math.max(0, Math.min(15_000, args.wait_ms === undefined ? 5000 : Number(args.wait_ms) || 0));
      // Static check and the runtime probe run concurrently instead of serially.
      const startedAt = Date.now();
      const liveRunner = (await runnerAlive(s, ctx.caps)) && (await runnerHeartbeatFresh(s));
      const checkedSig = sig;
      const statPromise = args.static === false ? Promise.resolve(null) : runCheck(s, all, { limit: 40 });
      const report = await waitForRuntimeReport(s, ctx.caps, readSig, () => latestReport(s), wait, { deadlineMs: ctx.deadlineMs - 1500, signal: ctx.signal, minAt: liveRunner ? startedAt : 0 });
      let stat = await statPromise;
      if (stat && sig !== checkedSig) stat = await runCheck(s, all, { limit: 40 });
      if (!all.length) return { ok: true, message: "workspace is empty — write the app's files first" };
      const status = !report ? "none" : report.sig === sig && (report.at >= startedAt || !(await runnerHeartbeatFresh(s))) ? "current" : "stale";
      const runtime: Json = report
        ? {
          status,
          page: report.page,
          age_s: Math.round((Date.now() - report.at) / 1000),
          errors: await located(s, report.errors, all),
          warnings: report.warnings.slice(0, 10),
          console_lines: report.logs,
          console: (report.console ?? []).slice(-20),
          visual: report.visual ?? { verdict: "unknown", note: "no rendered-output probe reported yet" },
          pixels: pixelView(report.pixels, sig, report.page),
        }
        : { status, note: "no browser runner has run this workspace yet; open the dashboard to verify runtime behaviour", pixels: pixelView(undefined, sig) };
      const rtErrors = status === "current" ? report!.errors.length : 0;
      const errors = (stat?.errors ?? 0) + rtErrors;
      const rtWarnings = status === "current" ? report!.warnings.length : 0;
      const warnings = (stat?.warnings ?? 0) + rtWarnings;
      const testReport = await latestTests(s);
      const testStatus = !testReport
        ? { status: "none", note: "no app_test result has been recorded" }
        : {
          status: testReport.sig === sig ? "current" : "stale",
          age_s: Math.round((Date.now() - testReport.at) / 1000),
          passed: testReport.passed,
          failed: testReport.failed,
          failures: testReport.failures.slice(0, 12),
        };
      const testFailures = testReport?.sig === sig ? Math.max(0, testReport.failed) : 0;
      const blankOutput = status === "current" && visualBlank(report?.visual);
      const next = blankOutput
        ? `The preview rendered a completely ${report!.visual!.verdict === "blank-black" ? "black" : report!.visual!.verdict === "blank-white" ? "white" : "blank"} output (visual.verdict=${report!.visual!.verdict}: ${report!.visual!.visible_elements} visible elements, ${report!.visual!.text_chars} text chars). Do not claim success or failure of the write yet: find why nothing rendered (blocked/CSP script, on-load exception, empty body, same-color text/background, canvas never painted), fix it, and re-run app_debug until visual.verdict is ok.`
        : errors
        ? "Fix every error listed (start with static ones: they often cause the runtime ones), then call app_debug again with wait_ms to confirm."
        : testFailures
        ? `The current app_test run has ${testFailures} failure(s). Inspect the reported test/case and failure details, fix the app or an incorrect test expectation, then rerun app_test {all: true}.`
        : warnings
        ? `No blocking errors, but ${warnings} warning(s) remain. Review the static/runtime warning diagnostics below; fix real type, compatibility, and failed-resource warnings (do not silence them), and explain any intentionally server-only or external warning. Re-run app_debug to confirm.`
        : status === "current"
        ? "No errors or warnings: the current files load and run cleanly in the preview."
        : status === "stale"
        ? "No static errors; runtime is still unverified — the browser has not reported the current files yet (keep the dashboard tab visible and call app_debug with wait_ms again)."
        : "No static errors; runtime unverified (no browser runner connected).";
      return { ok: errors === 0 && warnings === 0 && testFailures === 0 && !blankOutput, runtime_verified: status === "current", sig, ...(stat ? { static: stat } : {}), runtime, tests: testStatus, warning_count: warnings, next };
    },
  },
];
