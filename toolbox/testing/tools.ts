import { operationalNumber } from "../../engine/operational-settings.ts";
import { allManifests, workspaceSig } from "../files.ts";
import { store } from "../store.ts";
import type { Json, ToolSpec } from "../types.ts";
import { ulid } from "../util.ts";
import { collectCases, fitResult, live, runnerAlive, summarize, touchRunner } from "./cases.ts";
import type { CaseResult, TestJob, TestSummary } from "./cases.ts";
import { takeProbe } from "./probe.ts";

export const testingTools: ToolSpec[] = [
  {
    name: "app_test",
    kind: "files",
    observes: true,
    // Settled only when tests actually ran; no_runner/runner_error may
    // re-run a bounded number of times, then replay.
    observesSettled: (result) => (result as { status?: unknown } | null)?.status === "ran",
    unchangedArgs: (args) => ({ steps: args.steps, name: args.name, page: args.page, file: args.file, all: args.all }),
    aliases: ["test_app_ui", "run_tests", "e2e_test", "ui_test", "run_app_tests"],
    timeoutMs: 75_000,
    description:
      "Open the workspace app in a fresh hidden browser preview and test it. UI cases are step lists; each step is one action: {click: css} {dblclick: css} {type: css, text, clear?} {press: key, on?: css} {select: css, value} {check: css, value?: bool} {wait: ms} {wait_for: css, timeout_ms?} {expect: css, text?: substring, equals?, count?, visible?, value?, exists?: bool, attributes?: {name: string|boolean|null}, classes?: string[], checked?: bool, disabled?: bool, timeout_ms?} {eval: js expression, equals?}. In attributes, a string means exact value, true means the attribute must exist, and false/null means it must be absent; classes checks that every listed CSS class is present. Expect and wait_for retry until they pass (default 2 s). A case fails on the first failing step or on an uncaught error, and reports the step, message and page HTML/text at that moment. Pass `steps` inline, `file` for one test file, or `all: true` for every workspace test: *.test.json UI cases and *.test.js|ts|jsx|tsx unit tests using test()/it()/describe(), expect(v).toBe/toEqual/toContain/toBeTruthy/toBeGreaterThanOrEqual/toHaveProperty/toThrow/…, assert(). Write tests as files so they can be rerun after every fix.",
    parameters: {
      type: "object",
      properties: {
        steps: { type: "array", items: { type: "object" }, description: "Inline UI case." },
        name: { type: "string", description: "Name for the inline case." },
        page: { type: "string", description: "Page to open (default: the preview's entry point)." },
        file: { type: "string", description: "One test file." },
        all: { type: "boolean", description: "Run every test file in the workspace (the default when nothing else is given)." },
        timeout_ms: { type: "integer", minimum: 5000, maximum: 60000, default: 30000 },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const all = live(await allManifests(s));
      if (!all.length) throw new Error("workspace is empty — build the app first");
      const cases = await collectCases(s, all, args);
      if (!cases.length) throw new Error('no tests found — write tests/<flow>.test.json ({"name": "...", "steps": [{"click": "#add"}, {"expect": "#count", "text": "1"}]}) or a *.test.js unit test, or pass steps inline');
      const sig = await workspaceSig(s, all);
      const timeout = Math.max(5000, Math.min(60000, Number(args.timeout_ms ?? 30000)));
      const job: TestJob = { id: ulid(), sig, at: Date.now(), timeout_ms: timeout, cases };
      await s.put(["app", "jobs", job.id], job, 120_000);
      const startedAt = performance.now();
      const pickupGraceMs = operationalNumber("KONO_RUNNER_PICKUP_GRACE_MS");
      const deadline = Math.min(ctx.deadlineMs - 1000, startedAt + timeout + 4000);
      let result: { results?: CaseResult[]; error?: string } | null = null;
      while (!result && performance.now() < deadline && !ctx.signal.aborted) {
        await new Promise((r) => setTimeout(r, operationalNumber("KONO_TEST_RESULT_POLL_MS")));
        result = await s.get(["app", "result", job.id]);
        // Nobody picked the job up within the pickup grace: no dashboard
        // is running tests. Tests set the grace to 0; production keeps
        // giving a just-opening dashboard time to appear.
        if (!result && performance.now() - startedAt >= pickupGraceMs && !(await s.get<TestJob>(["app", "jobs", job.id]))?.taken && !(await runnerAlive(s, ctx.caps))) break;
      }
      if (!result) {
        await s.del(["app", "jobs", job.id]);
        return { ok: false, status: "no_runner", cases: cases.length, message: "No browser picked up the test run: tests execute in the dashboard's hidden preview, which runs while a chat reply is streaming or the workspace panel is open. Static checks (ws_check) still apply." };
      }
      if (result.error) return { ok: false, status: "runner_error", message: result.error };
      const results = result.results ?? [];
      const sum = summarize(results);
      const summary: TestSummary = { sig, at: Date.now(), ...sum, failures: sum.failures.slice(0, 20) };
      await s.put(["app", "tests"], summary, 86_400_000);
      return { ok: sum.failed === 0, status: "ran", sig, passed: sum.passed, failed: sum.failed, results };
    },
  },
  {
    name: "app_runner",
    kind: "files",
    admin: true,
    timeoutMs: 30_000,
    description: "Internal: the dashboard takes queued app_test jobs and runtime probe requests (op=take, also a liveness heartbeat) and returns their results (op=done). take long-polls: with wait_ms it holds server-side until a job or probe appears instead of making the dashboard hammer the endpoint.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["take", "done"] },
        id: { type: "string" },
        result: { type: "object" },
        wait_ms: { type: "integer", minimum: 0, maximum: 25000, description: "take only: hold the call this long waiting for a job to appear." },
      },
      required: ["op"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      if (args.op === "take") {
        await touchRunner(s);
        // Long-poll: check the queue, then wait server-side and re-check,
        // so one held request replaces dozens of empty dashboard polls.
        const waitMs = Math.max(0, Math.min(25_000, Number(args.wait_ms ?? 0)));
        const until = performance.now() + waitMs;
        let lastHb = performance.now();
        for (;;) {
          // Oldest untaken first; concurrent agents each queue their own job.
          const job = (await s.list<TestJob>(["app", "jobs"], { limit: 20 })).map((r) => r.value).filter((j) => j && !j.taken).sort((a, b) => a.at - b.at)[0];
          if (job) {
            job.taken = Date.now();
            await s.put(["app", "jobs", job.id], job, 120_000);
            return { job };
          }
          const probe = await takeProbe(s);
          if (probe) return { job: null, probe };
          if (performance.now() >= until || ctx.signal.aborted) return { job: null };
          await new Promise((r) => setTimeout(r, operationalNumber("KONO_RUNNER_TAKE_POLL_MS")));
          // Keep the liveness heartbeat fresh for the whole hold (previously a
          // 20 s hold outlived the 10 s window and runnerAlive flapped false).
          if (performance.now() - lastHb >= 1500) { await touchRunner(s); lastHb = performance.now(); }
        }
      }
      await touchRunner(s);
      const id = String(args.id ?? "");
      if (!id) throw new Error("id is required");
      const raw = (args.result ?? {}) as Json;
      await s.put(["app", "result", id], fitResult(raw), 300_000);
      await s.del(["app", "jobs", id]);
      return { stored: true };
    },
  },
];
