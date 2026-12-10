import { operationalNumber } from "../../engine/operational-settings.ts";
/** Workspace test runner & build gate — see toolbox/testing/*.ts. */

import { readAll } from "../files.ts";
import type { Manifest } from "../files.ts";
import type { store } from "../store.ts";
import type { Json, ToolCaps } from "../types.ts";
import { text, truncate } from "../util.ts";

type S = ReturnType<typeof store>;
export const live = (all: Manifest[]) => all.filter((m) => !/(^|\/)\.gitkeep$/.test(m.path));

export const UI_TEST = /\.test\.json$/i;
export const UNIT_TEST = /\.test\.(m?js|jsx|tsx?)$/i;
const ACTIONS = ["click", "dblclick", "type", "press", "select", "check", "wait", "wait_for", "expect", "eval"] as const;

export interface UiCase { kind: "ui"; name: string; page?: string; steps: Json[]; source?: string }
export interface UnitCase { kind: "unit"; name: string; files: string[] }
export type TestCase = UiCase | UnitCase;
export interface TestJob { id: string; sig: string; at: number; taken?: number; timeout_ms: number; cases: TestCase[] }
export interface TestSummary { sig: string; at: number; passed: number; failed: number; failures: string[] }

// Long-polls refresh the heartbeat while held; idle browsers re-take within ~4 s.

export async function runnerHeartbeatFresh(s: S): Promise<boolean> {
  const hb = await s.get<{ at: number }>(["app", "runner"]);
  return Boolean(hb && Date.now() - hb.at < operationalNumber("KONO_RUNNER_FRESH_MS"));
}
export function touchRunner(s: S): Promise<void> {
  return s.put(["app", "runner"], { at: Date.now() }, 60_000);
}
export async function runnerAlive(s: S, caps?: ToolCaps): Promise<boolean> {
  if (caps?.runner) return true;
  return await runnerHeartbeatFresh(s);
}

function checkSteps(steps: unknown, where: string): Json[] {
  if (!Array.isArray(steps) || !steps.length) throw new Error(`${where}: steps must be a non-empty array`);
  return steps.map((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where}: step ${i + 1} must be an object`);
    const step = raw as Json;
    const acts = ACTIONS.filter((a) => a in step);
    if (acts.length !== 1) throw new Error(`${where}: step ${i + 1} needs exactly one action of ${ACTIONS.join(", ")} (got ${JSON.stringify(raw).slice(0, 120)})`);
    if (acts[0] === "expect") {
      if (typeof step.expect !== "string" || !step.expect.trim()) throw new Error(`${where}: step ${i + 1} expect needs a non-empty CSS selector`);
      if (step.attributes !== undefined) {
        if (!step.attributes || typeof step.attributes !== "object" || Array.isArray(step.attributes)) throw new Error(`${where}: step ${i + 1} attributes must be an object of attribute-name → expected value`);
        const entries = Object.entries(step.attributes as Json);
        if (entries.length > 24) throw new Error(`${where}: step ${i + 1} can check at most 24 attributes`);
        for (const [name, value] of entries) {
          if (!/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(name)) throw new Error(`${where}: step ${i + 1} has invalid attribute name ${JSON.stringify(name)}`);
          if (value !== null && typeof value !== "string" && typeof value !== "boolean") throw new Error(`${where}: step ${i + 1} attribute ${name} must expect a string, true, false, or null`);
        }
      }
      if (step.classes !== undefined) {
        if (!Array.isArray(step.classes) || step.classes.length > 24 || step.classes.some((c) => typeof c !== "string" || !c.trim() || /\s/.test(c))) {
          throw new Error(`${where}: step ${i + 1} classes must be an array of at most 24 non-empty class tokens`);
        }
      }
      for (const key of ["checked", "disabled"] as const) {
        if (step[key] !== undefined && typeof step[key] !== "boolean") throw new Error(`${where}: step ${i + 1} ${key} must be a boolean`);
      }
    }
    return step;
  });
}

/** Cases in one *.test.json file: a case object, an array of cases, or { cases }. */
export function parseUiFile(path: string, body: string): UiCase[] {
  let j: unknown;
  try { j = JSON.parse(body); } catch (e) { throw new Error(`${path}: invalid JSON — ${(e as Error).message}`); }
  const list = Array.isArray(j) ? j : j && typeof j === "object" && Array.isArray((j as Json).cases) ? (j as Json).cases as unknown[] : [j];
  return list.map((c, i) => {
    const o = (c ?? {}) as Json;
    const name = typeof o.name === "string" && o.name ? o.name : `${path}#${i + 1}`;
    return { kind: "ui", name, ...(typeof o.page === "string" ? { page: o.page } : {}), steps: checkSteps(o.steps, `${path} › ${name}`), source: path };
  });
}

export async function collectCases(s: S, all: Manifest[], args: Json): Promise<TestCase[]> {
  const cases: TestCase[] = [];
  const page = typeof args.page === "string" && args.page ? args.page : undefined;
  if (args.steps !== undefined) cases.push({ kind: "ui", name: String(args.name ?? "inline"), ...(page ? { page } : {}), steps: checkSteps(args.steps, "steps") });
  const files = typeof args.file === "string" && args.file ? [args.file.replace(/^\/+/, "")] : args.all === true || !cases.length ? all.map((m) => m.path).filter((p) => UI_TEST.test(p) || UNIT_TEST.test(p)) : [];
  const unit: string[] = [];
  for (const f of files) {
    const m = all.find((x) => x.path === f);
    if (!m) throw new Error(`no such test file: ${f}`);
    if (UI_TEST.test(f)) cases.push(...parseUiFile(f, text(await readAll(s, m))).map((c) => page && !c.page ? { ...c, page } : c));
    else if (UNIT_TEST.test(f)) unit.push(f);
    else throw new Error(`${f} is not a test file (*.test.json for UI steps, *.test.js|ts|jsx|tsx for unit tests)`);
  }
  if (unit.length) cases.push({ kind: "unit", name: "unit tests", files: unit });
  return cases;
}

export interface CaseResult { name: string; kind: string; ok: boolean; ms?: number; failure?: Json; errors?: Json[]; tests?: Json[]; skipped?: string }

export function summarize(results: CaseResult[]): { passed: number; failed: number; failures: string[] } {
  let passed = 0, failed = 0;
  const failures: string[] = [];
  for (const r of results) {
    if (r.kind === "unit" && Array.isArray(r.tests)) {
      for (const t of r.tests) { if (t.ok) passed++; else { failed++; failures.push(`${t.name}: ${truncate(String(t.message ?? "failed"), 200)}`); } }
      if (!r.ok && !r.tests.some((t) => !t.ok)) { failed++; failures.push(`${r.name}: ${truncate(String(r.failure?.message ?? r.errors?.[0]?.message ?? "failed"), 200)}`); }
      continue;
    }
    if (r.ok) passed++;
    else { failed++; failures.push(`${r.name}: ${truncate(String(r.failure?.message ?? r.errors?.[0]?.message ?? "failed"), 200)}`); }
  }
  return { passed, failed, failures };
}

/** KV values cap at 64 KiB: shed page snapshots first, then detail, never the verdicts. */
export function fitResult(raw: Json): Json {
  const results = (Array.isArray(raw.results) ? raw.results : []).slice(0, 60) as CaseResult[];
  const out = { results, ...(raw.error ? { error: String(raw.error).slice(0, 500) } : {}) };
  const size = () => new TextEncoder().encode(JSON.stringify(out)).length;
  if (size() < 60_000) return out;
  for (const r of results) if (r.failure) { delete r.failure.html; }
  if (size() < 60_000) return out;
  out.results = results.map((r) => ({
    name: truncate(String(r.name), 120), kind: r.kind, ok: r.ok, ms: r.ms,
    ...(r.failure ? { failure: { step: r.failure.step, action: r.failure.action, message: truncate(String(r.failure.message ?? ""), 400), text: truncate(String(r.failure.text ?? ""), 300) } } : {}),
    ...(r.errors?.length ? { errors: r.errors.slice(0, 3).map((e) => ({ message: truncate(String(e.message ?? ""), 300), path: e.path, line: e.line })) } : {}),
    ...(r.tests ? { tests: r.tests.slice(0, 80).map((t) => ({ name: truncate(String(t.name), 120), ok: t.ok, ...(t.ok ? {} : { message: truncate(String(t.message ?? ""), 300) }) })) } : {}),
  }));
  return out;
}

export async function latestTests(s: S): Promise<TestSummary | null> {
  return await s.get<TestSummary>(["app", "tests"]);
}
