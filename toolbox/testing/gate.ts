import { checkProject } from "../check.ts";
import { allManifests, readAll, workspaceSig } from "../files.ts";
import { latestReport } from "../project.ts";
import { store } from "../store.ts";
import type { Json, ToolCaps } from "../types.ts";
import { text } from "../util.ts";
import { UI_TEST, UNIT_TEST, latestTests, live, runnerAlive } from "./cases.ts";

export interface GateVerdict { done: boolean; message?: string; summary: Json }

/**
 * Is the workspace build finished? In order: static errors, runtime errors of
 * the current files, failing tests, then — when a browser can run them — no
 * passing test run against the current files. The first unmet condition
 * becomes the next instruction to the agent.
 */
export async function buildGate(caps: ToolCaps, opts: { startSig: string; force?: boolean; tests?: boolean; waitRuntimeMs?: number; signal?: AbortSignal }): Promise<GateVerdict> {
  const s = store(caps);
  const all = live(await allManifests(s));
  if (!all.length) return { done: true, summary: { reason: "empty" } };
  const sig = await workspaceSig(s, all);
  if (sig === opts.startSig && !opts.force) return { done: true, summary: { reason: "unchanged" } };
  const files = new Map<string, string | null>();
  await Promise.all(all.map(async (m) => files.set(m.path, m.binary || m.bytes > 512 * 1024 ? null : text(await readAll(s, m)))));
  const check = await checkProject(files, { semantic: true });
  const staticErrors = check.diagnostics.filter((d) => d.severity === "error");
  const runner = await runnerAlive(s, caps);
  let report = await latestReport(s);
  if (runner && opts.waitRuntimeMs) {
    const until = performance.now() + opts.waitRuntimeMs;
    while (report?.sig !== sig && performance.now() < until && !opts.signal?.aborted) {
      await new Promise((r) => setTimeout(r, 300));
      report = await latestReport(s);
    }
  }
  const runtime = report?.sig === sig ? report.errors : [];
  const tests = await latestTests(s);
  const testsCurrent = tests?.sig === sig ? tests : null;
  const hasTests = all.some((m) => UI_TEST.test(m.path) || UNIT_TEST.test(m.path));
  const summary: Json = { static_errors: staticErrors.length, runtime_errors: runtime.length, runner, tests: testsCurrent ? { passed: testsCurrent.passed, failed: testsCurrent.failed } : null, has_tests: hasTests };
  const loc = (p?: string, l?: number, c?: number) => p ? `${p}${l ? `:${l}${c ? `:${c}` : ""}` : ""} ` : "";
  const head = "[build gate] The build is not finished.";
  const tail = "Fix the causes (fs_read/fs_grep, then fs_patch with expect_sha256), then call app_debug with wait_ms and app_test {all: true}. Independent fixes can run in parallel with agent_team. Answer only when everything passes.";
  if (staticErrors.length || runtime.length) {
    return {
      done: false,
      summary,
      message: [
        head,
        ...(staticErrors.length ? [`Static errors (${staticErrors.length}):`, ...staticErrors.slice(0, 15).map((d) => `- ${loc(d.path, d.line, d.col)}${d.message}`)] : []),
        ...(runtime.length ? [`Runtime errors in the live preview (${runtime.length}):`, ...runtime.slice(0, 10).map((e) => `- ${loc(e.path, e.line, e.col)}${e.message}`)] : []),
        tail,
      ].join("\n"),
    };
  }
  if (testsCurrent && testsCurrent.failed > 0) {
    return { done: false, summary, message: [head, `Tests failing against the current files (${testsCurrent.failed} failed, ${testsCurrent.passed} passed):`, ...testsCurrent.failures.slice(0, 12).map((f) => `- ${f}`), "Decide for each whether the app or the test is wrong, fix it, and rerun app_test {all: true}. Answer only when everything passes."].join("\n") };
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
        "Answer only when the tests pass.",
      ].join("\n"),
    };
  }
  return { done: true, summary };
}
