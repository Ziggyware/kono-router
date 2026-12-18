import { checkProject } from "../check.ts";
import { allManifests, readAll, workspaceSig } from "../files.ts";
import { latestReport, visualBlank } from "../project.ts";
import { store } from "../store.ts";
import { withTaskTransition, type BoardTask } from "../task-board.ts";
import type { Json, ToolCaps } from "../types.ts";
import { text } from "../util.ts";
import { live, runnerAlive, runnerHeartbeatFresh, UI_TEST, UNIT_TEST, latestTests } from "./cases.ts";
import { waitForRuntimeReport } from "./probe.ts";
import { orderViolation } from "../files/order.ts";
import { modernAudit, modernGateMessage } from "./modern.ts";
import { fileSections, sectionReviewMessage, type ReviewFile } from "./review.ts";

export interface GateVerdict { done: boolean; message?: string; summary: Json }
export interface GateOptions {
  startSig: string;
  force?: boolean;
  tests?: boolean;
  /** Enforce task-board use for workspace-changing runs (default true). */
  tasks?: boolean;
  /** Enforce the Dec 2026 modern-standards sign-off checklist (default true). */
  modern?: boolean;
  /** Enforce the section-by-section "as good as I can make it?" review (default true). */
  review?: boolean;
  waitRuntimeMs?: number;
  /** 0-based gate round in this request: an unresponsive browser blocks only on attempt 0. */
  attempt?: number;
  /** Request start timestamp (ms): reports from before it do not verify a forced/waiting gate. */
  sinceAt?: number;
  signal?: AbortSignal;
}

/**
 * Is the workspace build finished? In order: static errors (immediate — no
 * point waiting 8 s for a runtime run of code that cannot parse), runtime
 * errors of the current files (actively probing the browser runner), failing
 * tests, then — when a browser can run them — no passing test run against the
 * current files. The first unmet condition becomes the next instruction.
 */
/** A project (not a lone scratch file) with no root README: two or more
 *  source files, or a package manifest, and nothing named README at the root. */
export function needsReadme(paths: string[]): boolean {
  const norm = paths.map((p) => p.replace(/^\.?\//, ""));
  if (norm.some((p) => /^readme(\.\w+)?$/i.test(p))) return false;
  const source = norm.filter((p) => !/(^|\/)\.[^/]+/.test(p) && /\.(html|js|mjs|jsx|ts|tsx|py|rs|go|java|rb|cs)$/i.test(p));
  const manifest = norm.some((p) => /^(package\.json|deno\.jsonc?|pyproject\.toml|Cargo\.toml|go\.mod|pom\.xml)$/.test(p));
  return source.length >= 2 || (manifest && source.length >= 1);
}

/** How often the task gate repeats an unchanged question before parking the leftovers. */
const GATE_TASK_ASKS = 2;
const stallHash = (text: string): string => {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
};
/** Open tasks the agent never closed: blocked + a note, never left active forever. */
async function parkStalledTasks(s: ReturnType<typeof store>, open: Array<{ id?: string }>): Promise<void> {
  const at = Date.now();
  for (const t of open) {
    if (!t.id) continue;
    const key = ["task", t.id];
    const cur = await s.get<BoardTask>(key).catch(() => null);
    if (!cur || (cur.status !== "pending" && cur.status !== "active" && cur.status !== "blocked")) continue;
    const note = "Left open at the end of the run: the task gate asked twice with no progress. Resume it, or cancel it if it is no longer needed.";
    await s.put(key, withTaskTransition({ ...cur, notes: note }, "blocked", at, undefined, note)).catch(() => {});
  }
}

export async function buildGate(caps: ToolCaps, opts: GateOptions): Promise<GateVerdict> {
  const callStartAt = Date.now();
  const s = store(caps);
  const all = live(await allManifests(s));
  if (!all.length) return { done: true, summary: { reason: "empty" } };
  let sig = await workspaceSig(s, all);
  if (sig === opts.startSig && !opts.force) return { done: true, summary: { reason: "unchanged" } };
  const files = new Map<string, string | null>();
  await Promise.all(all.map(async (m) => files.set(m.path, m.binary || m.bytes > 512 * 1024 ? null : text(await readAll(s, m)))));
  const check = await checkProject(files, { semantic: true });
  const staticErrors = check.diagnostics.filter((d) => d.severity === "error");
  const staticWarnings = check.diagnostics.filter((d) => d.severity === "warning");
  const warningLines = staticWarnings.slice(0, 20).map((d) => `- ${d.path}${d.line ? `:${d.line}${d.col ? `:${d.col}` : ""}` : ""} ${d.message}`);
  const warningSummary = { static_warnings: staticWarnings.length, warning_diagnostics: staticWarnings.slice(0, 20).map((d) => ({ path: d.path, line: d.line, col: d.col, source: d.source, message: d.message })) };
  const loc = (p?: string, l?: number, c?: number) => p ? `${p}${l ? `:${l}${c ? `:${c}` : ""}` : ""} ` : "";
  const head = "[build gate] The build is not finished.";
  const tail = "Fix errors and actionable warnings (fs_read/fs_grep, then fs_patch with expect_sha256); do not silence diagnostics. If a warning is intentionally server-only or an unavailable external dependency, explain why and keep it out of the browser entry path. Then call app_debug with wait_ms and app_test {all: true}. Independent fixes can run in parallel with agent_team. Answer only when verification is complete.";
  const hasTests = all.some((m) => UI_TEST.test(m.path) || UNIT_TEST.test(m.path));
  if (staticErrors.length) {
    return {
      done: false,
      summary: { static_errors: staticErrors.length, runtime_errors: 0, runtime_status: "skipped", has_tests: hasTests, ...warningSummary },
      message: [head, `Static errors (${staticErrors.length}):`, ...staticErrors.slice(0, 15).map((d) => `- ${loc(d.path, d.line, d.col)}${d.message}`), ...(warningLines.length ? ["", `Static warnings (${staticWarnings.length}) — fix actionable type/API issues or justify intentional server-only findings:`, ...warningLines] : []), tail].join("\n"),
    };
  }
  const gateStartAt = opts.sinceAt ?? callStartAt;
  const runner = await runnerAlive(s, caps);
  // A forced gate or an initial runtime wait must verify a run from THIS gate,
  // not rubber-stamp a cached report of the same content hash from before it
  // (e.g. A -> B -> A edits or an earlier session) while a live tab is around.
  const needFresh = Boolean(opts.force || (opts.waitRuntimeMs ?? 0) > 0) && (runner ? await runnerHeartbeatFresh(s) : false);
  const minAt = needFresh ? gateStartAt : 0;
  let report = await latestReport(s);
  if (runner && (report?.sig !== sig || (report && report.at < minAt))) {
    report = await waitForRuntimeReport(s, caps, () => workspaceSig(s), () => latestReport(s), opts.waitRuntimeMs ?? 0, { signal: opts.signal, minAt });
    sig = await workspaceSig(s);
  }
  const runtimeCurrent = report?.sig === sig && (report.errors.length > 0 || !(await runnerHeartbeatFresh(s)) || report.at >= minAt);
  const runtime = runtimeCurrent ? report!.errors : [];
  const tests = await latestTests(s);
  const testsCurrent = tests?.sig === sig ? tests : null;
  let runtimeStatus = runtimeCurrent ? "current" : report ? "stale" : "none";
  if (runner && !runtimeCurrent && (opts.attempt ?? 0) > 0) runtimeStatus = "unverified";
  const currentWarnings = runtimeCurrent ? report!.warnings : [];
  const runtimeWarningLines = currentWarnings.slice(0, 10).map((w) => `- ${w.path ?? ""}${w.line ? `:${w.line}${w.col ? `:${w.col}` : ""}` : ""} ${w.message}`);
  const summary: Json = { static_errors: 0, runtime_errors: runtime.length, runtime_warnings: currentWarnings.length, runtime_status: runtimeStatus, runner, tests: testsCurrent ? { passed: testsCurrent.passed, failed: testsCurrent.failed } : null, has_tests: hasTests, ...warningSummary };
  if (runtime.length) {
    return {
      done: false,
      summary,
      message: [head, `Runtime errors in the live preview (${runtime.length}):`, ...runtime.slice(0, 10).map((e) => `- ${loc(e.path, e.line, e.col)}${e.message}`), ...(warningLines.length ? ["", `Static warnings (${staticWarnings.length}):`, ...warningLines] : []), ...(runtimeWarningLines.length ? ["", `Runtime warnings (${runtimeWarningLines.length}):`, ...runtimeWarningLines] : []), tail].join("\n"),
    };
  }
  // Blank output is not success: a completely black/white rendered frame
  // (blocked on-load script, CSP exception, failed render) blocks sign-off
  // even with zero console errors. Verify the output before claiming either
  // success or failure of the write.
  if (runtimeCurrent && visualBlank(report?.visual)) {
    const v = report!.visual!;
    return {
      done: false,
      summary: { ...summary, visual: v },
      message: [head, `The preview output is completely ${v.verdict === "blank-black" ? "black" : v.verdict === "blank-white" ? "white" : "blank"} (visual.verdict=${v.verdict}: ${v.visible_elements} visible elements, ${v.text_chars} text chars, colors ${v.colors.join(" ") || "none"}).`, "Do not claim the write succeeded or failed yet. Find why nothing rendered — on-load script blocked by CSP or an exception, empty/unmounted body, text the same color as its background, or a canvas that never painted — fix it with fs_patch, then call app_debug { wait_ms: 8000 } and confirm visual.verdict is \"ok\" (not all black, not all white) before answering."].join("\n"),
    };
  }
  if (testsCurrent && testsCurrent.failed > 0) {
    return { done: false, summary, message: [head, `Tests failing against the current files (${testsCurrent.failed} failed, ${testsCurrent.passed} passed):`, ...testsCurrent.failures.slice(0, 12).map((f) => `- ${f}`), ...(warningLines.length ? ["", `Static warnings (${staticWarnings.length}):`, ...warningLines] : []), ...(runtimeWarningLines.length ? ["", `Runtime warnings (${runtimeWarningLines.length}):`, ...runtimeWarningLines] : []), "Decide for each whether the app or the test is wrong, fix it, and rerun app_test {all: true}. Answer only when everything passes."].join("\n") };
  }
  // A live browser was promised, we waited for its report, and it is still
  // heartbeating without one (usually a backgrounded dashboard tab). Ask once —
  // never every round, so a closed or throttled tab cannot loop until gateMax.
  if (runner && !runtimeCurrent && (opts.waitRuntimeMs ?? 0) > 0 && (opts.attempt ?? 0) === 0 && (await runnerHeartbeatFresh(s))) {
    return {
      done: false,
      summary: { ...summary, runtime_status: "pending" },
      message: [
        head,
        "Static checks pass, but the browser runner has not finished reporting a run of the current files yet (runtime unverified).",
        ...(warningLines.length ? [`Static warnings (${staticWarnings.length}):`, ...warningLines] : []),
        "Call app_debug { wait_ms: 8000 } to collect the live run, fix every error and actionable warning it reports, and confirm before answering.",
      ].join("\n"),
    };
  }
  if (runner && !testsCurrent && opts.tests !== false) {
    return {
      done: false,
      summary,
      message: [
        "[build gate] The build is clean, but the app has not been opened and tested since the last change.",
        hasTests
          ? "Run app_test {all: true} and fix whatever fails."
          : "Write tests that exercise what the user asked for: tests/<flow>.test.json UI cases ({\"name\", \"steps\": [{\"click\": css}, {\"type\": css, \"text\"}, {\"expect\": css, \"text\"}]}) for each user-visible flow, plus *.test.js unit tests for non-trivial logic. A tester sub-agent (agent_team) can write them while you review. Then run app_test {all: true} and fix whatever fails.",
        ...(warningLines.length ? ["", `Static warnings (${staticWarnings.length}) to fix or justify:`, ...warningLines] : []),
        "Answer only when the tests pass and warnings have been reviewed.",
      ].join("\n"),
    };
  }
  if (opts.tasks !== false) {
    const board = (await s.list<{ id?: string; title?: string; status?: string; assignee?: string; notes?: string; updated?: number; created?: number }>(["task"], { limit: 500 }))
      .map((r) => r.value).filter((t) => t && typeof t.title === "string");
    const since = opts.sinceAt ?? 0;
    const touched = board.filter((t) => Math.max(t.updated ?? 0, t.created ?? 0) >= since);
    const open = touched.filter((t) => t.status === "pending" || t.status === "active" || (t.status === "blocked" && !t.notes?.trim()));
    if (!touched.length || open.length) {
      // Never hold a run hostage: the same unchanged question is asked at most
      // GATE_TASK_ASKS times. After that the leftovers are parked as blocked
      // (with a note, so the UI shows why) and the run is allowed to finish.
      const stallKey = ["gate", "task-stall", stallHash(open.map((t) => `${t.id ?? t.title}:${t.status}`).sort().join("|") || "no-tasks")];
      const asked = (await s.get<{ n: number }>(stallKey).catch(() => null))?.n ?? 0;
      if (asked >= GATE_TASK_ASKS) {
        await parkStalledTasks(s, open);
      } else {
        await s.put(stallKey, { n: asked + 1 }, 3_600_000).catch(() => {});
        return {
          done: false,
          summary: { ...summary, tasks: { touched: touched.length, open: open.length, asked: asked + 1 } },
          message: [
            "[task gate] Workspace work must be tracked on the task board, and incomplete tasks block a done claim.",
            ...(!touched.length ? ["No task was created or updated during this run. Call task {op:\"add\", kind:\"feature\", title:<feature>} for each feature (it creates scope/design/implement/test/complete sub-tasks) or assign existing tasks, mark active before starting, then advance them as you work."] : []),
            ...(open.length ? [`Incomplete tasks (${open.length}):`, ...open.slice(0, 15).map((t) => `- [${t.status}] ${t.title}${t.assignee ? ` @${t.assignee}` : " (unassigned — assign an owner)"}`), "Finish each one and mark it done with verification evidence, or mark it blocked with notes naming the genuine blocker."] : []),
            asked + 1 >= GATE_TASK_ASKS
              ? "This is the last time this gate asks: tasks still open afterwards are parked as blocked and the run ends."
              : "Answer only when every task from this run is done (or blocked with a stated reason).",
          ].join("\n"),
        };
      }
    }
  }
  if ((opts.attempt ?? 0) === 0 && opts.sinceAt) {
    const changed = all.filter((m) => m.mtime >= opts.sinceAt!)
      .map((m) => ({ path: m.path, mtime: m.mtime }));
    const violation = orderViolation(changed);
    if (violation) {
      return {
        done: false,
        summary: { ...summary, order: "tests-before-source" },
        message: ["[order gate] Source files come before tests.", violation].join("\n"),
      };
    }
  }
  // Modern sign-off: clean + tested is necessary, not sufficient. A generated
  // app must meet Dec 2026 standards (shell, semantics/a11y, responsive +
  // focus + motion + color-scheme, secure loading, no legacy JS) before the
  // agent may call it complete. Sub-agents are exempt via opts.modern=false;
  // the lead signs off. KONO_MODERN_GATE=0 is the operator kill switch.
  const modern = opts.modern !== false && Deno.env.get("KONO_MODERN_GATE") !== "0" ? modernAudit(files) : null;
  const modernSummary = modern?.applicable
    ? { modern: { score: modern.score, passed: modern.passed, total: modern.total, findings: modern.findings.map((f) => f.id), advisories: modern.advisories.map((f) => f.id) } }
    : {};
  if (modern?.applicable && modern.findings.length) {
    return { done: false, summary: { ...summary, ...modernSummary }, message: modernGateMessage(modern) };
  }
  // README: every project ships one (features, configuration, build, run,
  // tests). Asked once per content version so an agent that deliberately
  // skips it is not looped; sub-agents exempt via opts.review=false and
  // KONO_README_GATE=0 is the operator kill switch.
  if (opts.review !== false && Deno.env.get("KONO_README_GATE") !== "0" && needsReadme(all.map((m) => m.path))) {
    const readmeKey = ["app", "readme-asked", sig];
    if (!(await s.get(readmeKey).catch(() => null))) {
      await s.put(readmeKey, { at: Date.now() }, 86_400_000).catch(() => {});
      return {
        done: false,
        summary: { ...summary, ...modernSummary, readme: "missing" },
        message: [
          "[readme gate] This project has no README.md.",
          "Create README.md in the project root with fs_write: project name and one-paragraph summary, features, requirements, configuration (settings/env vars and defaults), install and build instructions, how to run it, how to run the tests, project structure, usage examples, troubleshooting and license.",
          "Keep it accurate to the files that exist — do not describe features that were not built.",
        ].join("\n"),
      };
    }
  }
  // Section-by-section review: the last sign-off step. The first time this
  // exact workspace content reaches a clean gate, send the agent back to walk
  // every changed file section by section asking "is this as good as I can
  // make this part?" and improve what is improvable. The reviewed signature
  // is recorded, so unchanged content passes next round; any edit produces a
  // new signature and re-opens review. Sub-agents exempt via opts.review=false;
  // KONO_SECTION_REVIEW=0 is the operator kill switch.
  let reviewSummary: Json = {};
  if (opts.review !== false && Deno.env.get("KONO_SECTION_REVIEW") !== "0") {
    const reviewKey = ["app", "section-review", sig];
    const recorded = await s.get<{ at: number }>(reviewKey).catch(() => null);
    if (!recorded) {
      const since = opts.sinceAt ?? 0;
      const changedPaths = all.filter((m) => !m.binary && files.get(m.path) != null && (!since || m.mtime >= since)).map((m) => m.path);
      const reviewFiles: ReviewFile[] = (changedPaths.length ? changedPaths : [...files.keys()].filter((p) => files.get(p) != null))
        .slice(0, 12)
        .map((p) => ({ path: p, sections: fileSections(p, files.get(p)!), totalLines: files.get(p)!.split("\n").length }));
      if (reviewFiles.length) {
        await s.put(reviewKey, { at: Date.now(), files: reviewFiles.map((f) => f.path) }, 86_400_000).catch(() => {});
        const sections = reviewFiles.reduce((n, f) => n + f.sections.length, 0);
        return {
          done: false,
          summary: { ...summary, ...modernSummary, section_review: { files: reviewFiles.length, sections, status: "sent-back" } },
          message: sectionReviewMessage(reviewFiles, [...warningLines, ...runtimeWarningLines]),
        };
      }
    } else {
      reviewSummary = { section_review: { status: "recorded", at: recorded.at } };
    }
  }
  if ((staticWarnings.length || currentWarnings.length) && (opts.attempt ?? 0) === 0) {
    return {
      done: false,
      summary: { ...summary, warning_status: "needs-review" },
      message: [
        "[build gate] Review these warnings before finishing. They are non-blocking after this review round, but must not be silently ignored.",
        ...(warningLines.length ? [`Static warnings (${staticWarnings.length}):`, ...warningLines] : []),
        ...(runtimeWarningLines.length ? [`Runtime warnings (${runtimeWarningLines.length}):`, ...runtimeWarningLines] : []),
        "Fix actionable type/API/resource warnings and rerun app_debug. For an intentional server-only warning or an external dependency unavailable in the browser, explain the constraint and keep it out of the preview entry path.",
      ].join("\n"),
    };
  }
  return { done: true, summary: { ...summary, ...modernSummary, ...reviewSummary, ...(staticWarnings.length || currentWarnings.length ? { warning_status: "unresolved-after-review" } : {}) } };
}
