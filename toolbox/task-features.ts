// Granular task board: one FEATURE task per feature, each with five phase
// sub-tasks (scope → design → implement → test → complete), plus the
// completion judgement that decides whether a task is really finished.
//
// Pure functions only (no KV, no clock) so the tool (toolbox/task.ts), the
// board helpers and the tests share one definition. The browser mirrors the
// phase list in ui/chat-queue-tasks.js (FEATURE_PHASES) — keep them aligned.

import type { BoardTask } from "./task-board.ts";

export type TaskKind = "feature" | "scope" | "design" | "implement" | "test" | "complete";
export type PhaseKind = Exclude<TaskKind, "feature">;
export type TaskTrait = "calc" | "graphics";

export const PHASE_KINDS: readonly PhaseKind[] = ["scope", "design", "implement", "test", "complete"];
export const TASK_KINDS: readonly TaskKind[] = ["feature", ...PHASE_KINDS];

export const isTaskKind = (v: unknown): v is TaskKind => typeof v === "string" && (TASK_KINDS as readonly string[]).includes(v);
export const isPhaseKind = (v: unknown): v is PhaseKind => typeof v === "string" && (PHASE_KINDS as readonly string[]).includes(v);

/** Default owner per phase (roles the team tool already knows). */
const PHASE_ASSIGNEE: Record<PhaseKind, string> = {
  scope: "lead",
  design: "lead",
  implement: "builder",
  test: "tester",
  complete: "reviewer",
};
const PHASE_LABEL: Record<PhaseKind, string> = {
  scope: "Scope",
  design: "Design",
  implement: "Implement",
  test: "Test",
  complete: "Complete",
};

// ---------- traits: does the work involve calculations / graphics? ----------

const CALC_RE =
  /\b(calculat\w*|comput(?:e|es|ed|ing|ation\w*)|formula\w*|equation\w*|convert\w*|conversion\w*|physics|simulat\w*|trajector\w*|velocity|acceleration|gravity|orbit\w*|matri(?:x|ces)|vector\w*|quaternion\w*|interpolat\w*|projection|transform\w*|scale|scaling|dpi|ppi|distance|angle\w*|coordinate\w*|checksum|interest|tax|percent\w*|statistic\w*|math\w*|units)\b/i;
const GRAPHICS_RE =
  /\b(webgl2?|webgpu|three\.?js|babylon\w*|opengl|vulkan|canvas|shader\w*|glsl|wgsl|3d|2d graphics|render(?:er|ing)?|viewport|camera|projection|starfield|sprite\w*|particles?|svg chart|map tiles?|cad|plot(?:ting)?)\b/i;

/** Traits inferred from free text (title, notes, acceptance). */
export function detectTraits(...texts: Array<string | string[] | undefined>): TaskTrait[] {
  const text = texts.flatMap((t) => (Array.isArray(t) ? t : [t ?? ""])).join("\n");
  const out: TaskTrait[] = [];
  const graphics = GRAPHICS_RE.test(text);
  if (graphics || CALC_RE.test(text)) out.push("calc");
  if (graphics) out.push("graphics");
  return out;
}

// ---------- feature plan ----------

export interface PhasePlan {
  kind: PhaseKind;
  title: string;
  assignee: string;
  acceptance: string[];
  notes: string;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** Normalised evidence key: case/quote/punctuation/spacing folded, so a
 *  criterion restated with different casing or punctuation still matches
 *  the acceptance line it answers. */
export const evidenceKey = (s: string): string =>
  s.normalize("NFKC").toLowerCase()
    .replace(/[“”„]/g, '"').replace(/[‘’‚]/g, "'")
    .replace(/[^a-z0-9]+/g, " ").trim();

/** The five sub-tasks of one feature. Acceptance text is concrete so the
 *  verification evidence has something specific to answer. */
export function featurePhasePlan(
  feature: string,
  opts: { phases?: readonly PhaseKind[]; traits?: readonly TaskTrait[]; notes?: string; extraAcceptance?: readonly string[] } = {},
): PhasePlan[] {
  const name = clip(feature.replace(/\s+/g, " ").trim(), 90);
  const traits = new Set(opts.traits ?? []);
  const wanted = (opts.phases?.length ? PHASE_KINDS.filter((k) => opts.phases!.includes(k)) : PHASE_KINDS);
  const crit: Record<PhaseKind, string[]> = {
    scope: [`Scope of "${name}" written down: inputs, outputs, boundaries and what is out of scope`],
    design: [
      `Design of "${name}" recorded: modules/files, data model and interfaces`,
      ...(traits.has("graphics")
        ? [`Graphics design states screen size, DPI (devicePixelRatio), projection, view transform and unit scales (mm/um/m/km/nm)`]
        : traits.has("calc")
        ? [`Design states the units and scale of every calculated quantity`]
        : []),
    ],
    implement: [
      `"${name}" implemented in named source files that match the design`,
      ...(traits.has("calc") ? [`Calculated values use unit-suffixed names (_mm, _um, _m, _km, _nm, _px) with unit comments`] : []),
    ],
    test: [
      `Tests for "${name}" run and pass, covering expected behaviour and edge cases`,
      ...(traits.has("calc") ? [`Calculation test cases assert expected values (with tolerance and units)`] : []),
    ],
    complete: [
      `"${name}" checked against its scope: no open sub-tasks, README/docs reflect it`,
      // The requester's own acceptance criteria are verified at sign-off.
      ...(opts.extraAcceptance ?? []).map((c) => clip(c.trim(), 240)).filter(Boolean),
    ].slice(0, 20),
  };
  const goal: Record<PhaseKind, string> = {
    scope: "Decide exactly what this feature must do and what it will not do.",
    design: "Decide structure, interfaces and data before writing code.",
    implement: "Write the code for the feature, following the design.",
    test: "Write and run tests that prove the feature works; run the suite.",
    complete: "Final check: scope met, tests green, docs updated, nothing left open.",
  };
  return wanted.map((kind) => ({
    kind,
    title: `${PHASE_LABEL[kind]}: ${name}`,
    assignee: PHASE_ASSIGNEE[kind],
    acceptance: crit[kind],
    notes: goal[kind],
  }));
}

// ---------- relations & rollup ----------

export const childrenOf = (list: BoardTask[], parentId: string): BoardTask[] =>
  list.filter((t) => t.parent_id === parentId).sort((a, b) =>
    phaseIndex(a.kind) - phaseIndex(b.kind) || a.created - b.created
  );

const phaseIndex = (k: TaskKind | undefined): number => {
  const i = PHASE_KINDS.indexOf(k as PhaseKind);
  return i < 0 ? PHASE_KINDS.length : i;
};

export interface Rollup {
  total: number;
  done: number;
  cancelled: number;
  active: number;
  blocked: number;
  pending: number;
  /** done / (total - cancelled), 0..100. */
  pct: number;
  /** Status the parent should have given its children. */
  status: BoardTask["status"];
}

export function featureRollup(children: BoardTask[]): Rollup {
  const c = { total: children.length, done: 0, cancelled: 0, active: 0, blocked: 0, pending: 0 };
  for (const t of children) c[t.status]++;
  const live = c.total - c.cancelled;
  const pct = live > 0 ? Math.round((c.done / live) * 100) : c.total > 0 ? 100 : 0;
  let status: BoardTask["status"];
  if (c.total === 0) status = "pending";
  else if (live === 0) status = "cancelled";
  else if (c.done === live) status = "done";
  else if (c.active > 0) status = "active";
  else if (c.blocked > 0) status = "blocked";
  else if (c.done > 0) status = "active"; // work has started: next phase is just not claimed yet
  else status = "pending";
  return { ...c, pct, status };
}

// ---------- completion judgement ----------

const PLACEHOLDER_EVIDENCE =
  /^(?:done|ok|okay|yes|y|true|pass(?:ed|es)?|fine|good|works?|working|complete[d]?|finished|verified|checked|fixed|n\/?a|none|nothing|tbd|todo|later|looks? good|lgtm|see above|as (?:above|expected)|all good|it works|no issues?)[\s.!]*$/i;

const TEST_EVIDENCE_RE =
  /(?:\b\d+\s*(?:tests?|specs?|cases?|assertions?|checks?|passed|passing)\b|\b(?:passed|passing|all green|green|exit(?:ed)?(?: code)?\s*0)\b|\b[\w./-]*test[\w./-]*\.(?:ts|js|mjs|py|rs|go|rb|java|cs)\b|\b(?:deno|npm|pnpm|yarn|bun|pytest|cargo|go|vitest|jest|mocha|dotnet|mvn|gradle)\s+(?:run\s+)?test\b)/i;
const EXPECTED_VALUE_RE =
  /\b(?:expected?|expects?|assert\w*|toBeCloseTo|toEqual|equals?|approx\w*|tolerance|epsilon|within|±|golden)\b|[=≈]\s*-?\d/i;
const ARTIFACT_RE = /(?:[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|mjs|jsx|py|rs|go|rb|java|cs|css|html|json|md|glsl|wgsl|vert|frag|sql|sh)\b|\b(?:function|class|module|commit|endpoint|route|component)\b)/i;
const GRAPHICS_EVIDENCE_RE = /\b(?:dpi|ppi|devicepixelratio|dpr|viewport|screen|projection|view\s*(?:matrix|transform)|world|mm|um|µm|km|nm|metre|meter|pixel)/i;
const UNIT_EVIDENCE_RE = /(?:\b(?:mm|um|µm|nm|km|px|metres?|meters?|millimet\w+|micromet\w+|kilomet\w+|nanomet\w+|units?)\b|_(?:mm|um|nm|km|m|px)\b)/i;
const SCOPE_DESIGN_MIN = 16;

/** Why a piece of evidence does not count, or null when it is acceptable.
 *  Deliberately lenient for plain tasks (short artifact paths like
 *  "docs/client.md" are valid); strict only for placeholders/echoes. */
export function evidenceProblem(criterion: string, evidence: string): string | null {
  const e = evidence.replace(/\s+/g, " ").trim();
  if (!e) return "empty";
  if (PLACEHOLDER_EVIDENCE.test(e)) return `"${clip(e, 30)}" is a placeholder, not evidence — name the test, file, command output or observed value`;
  if (e.length < 4) return "too short to be evidence";
  if (evidenceKey(e) === evidenceKey(criterion)) return "evidence only repeats the criterion — say what was observed";
  return null;
}

export interface CompletionInput {
  task: BoardTask;
  list: BoardTask[];
}

/** Everything that stops `task` being marked done. Empty array = complete.
 *  Layers: dependencies → per-criterion evidence quality → kind-specific
 *  proof (test run, artifact, units) → feature rollup (all sub-tasks). */
export function completionBlockers({ task, list }: CompletionInput): string[] {
  const out: string[] = [];
  const byId = new Map(list.map((t) => [t.id, t]));
  const sameFeature = (d: BoardTask) => !!task.parent_id && d.parent_id === task.parent_id;
  for (const id of task.depends_on ?? []) {
    const dep = byId.get(id);
    // A cancelled sibling phase (e.g. scope skipped) must not wedge the chain.
    if (dep?.status === "done" || (dep?.status === "cancelled" && sameFeature(dep))) continue;
    out.push(`dependency not done: ${dep ? `${dep.id} "${clip(dep.title, 60)}" is ${dep.status}` : `${id} (missing)`}`);
  }

  const entries = (task.verification ?? []).map((v) => ({
    criterion: String((v as { criterion?: unknown }).criterion ?? ""),
    evidence: String((v as { evidence?: unknown }).evidence ?? "").trim(),
  }));
  const acceptance = task.acceptance ?? [];
  // Evidence is looked up case/quote/punctuation-insensitively, and a
  // criterion restated (clipped or extended) still counts when it answers
  // exactly one criterion — mechanical key drift must not read as "no
  // evidence at all".
  const byKey = new Map<string, { evidence: string }>();
  for (const v of entries) {
    const k = evidenceKey(v.criterion);
    if (!k) continue;
    const cur = byKey.get(k);
    if (!cur || (!cur.evidence && v.evidence)) byKey.set(k, { evidence: v.evidence });
  }
  const relMatch = (vk: string, k: string) => vk.length >= 8 && (k.startsWith(vk) || vk.startsWith(k));
  const findEvidence = (criterion: string): string => {
    const k = evidenceKey(criterion);
    const exact = byKey.get(k);
    if (exact?.evidence) return exact.evidence;
    const heads = entries.filter((v) => {
      const vk = evidenceKey(v.criterion);
      return v.evidence && vk && relMatch(vk, k) &&
        !acceptance.some((c) => c !== criterion && relMatch(vk, evidenceKey(c)));
    });
    return heads.length === 1 ? heads[0].evidence : "";
  };
  const missing: string[] = [];
  for (const criterion of acceptance) {
    const ev = findEvidence(criterion);
    if (!ev) { missing.push(criterion); continue; }
    const bad = evidenceProblem(criterion, ev);
    if (bad) out.push(`weak evidence for "${clip(criterion, 70)}": ${bad}`);
  }
  if (missing.length) {
    // Say how to fix it, once: callers that only read "evidence missing"
    // retry with the proof in the wrong field or rewrite the criteria.
    out.push(`acceptance evidence missing: ${missing[0]} — record it with evidence="what you observed (test name, file path, observed value)" (applies to every unverified criterion) or verification=[{"criterion": "…", "evidence": "…"}]`);
    for (const c of missing.slice(1)) out.push(`acceptance evidence missing: ${c}`);
    // Evidence keyed to no real criterion is the usual cause: surface it
    // instead of leaving the caller to guess why nothing matched.
    const orphans = entries.filter((v) =>
      v.evidence && v.criterion && !acceptance.some((c) => evidenceKey(c) === evidenceKey(v.criterion)) &&
      !acceptance.some((c) => relMatch(evidenceKey(v.criterion), evidenceKey(c))));
    for (const o of orphans.slice(0, 3)) {
      out.push(`verification evidence keyed to "${clip(o.criterion, 60)}" matches no acceptance criterion — key each entry by its criterion text exactly`);
    }
  }

  const proof = [...byKey.values()].map((v) => v.evidence).filter(Boolean).join("\n");
  const traits = new Set(task.traits ?? []);
  const kind = task.kind;
  if (kind && kind !== "feature" && (task.acceptance?.length ?? 0) > 0) {
    if ((kind === "scope" || kind === "design") && proof.length < SCOPE_DESIGN_MIN) {
      out.push(`${kind} evidence must state the actual ${kind === "scope" ? "scope decisions" : "design decisions"} (or the notes/file where they are written)`);
    }
    if (kind === "design" && traits.has("graphics") && !GRAPHICS_EVIDENCE_RE.test(proof)) {
      out.push("graphics design evidence must mention screen size/DPI, projection or view transform, and unit scale (mm/um/m/km/nm)");
    }
    if (kind === "implement" && !ARTIFACT_RE.test(proof)) {
      out.push("implement evidence must name the file(s), function(s) or commit that contain the work");
    }
    if (kind === "implement" && traits.has("calc") && !UNIT_EVIDENCE_RE.test(proof)) {
      out.push("implement evidence for calculations must state the units/scale used (e.g. _mm, _m, _px)");
    }
    if (kind === "test") {
      if (!TEST_EVIDENCE_RE.test(proof)) out.push("test evidence must show a test run result (e.g. 'deno test: 12 passed', a test file name, or exit code 0)");
      if (traits.has("calc") && !EXPECTED_VALUE_RE.test(proof)) {
        out.push("calculation tests must assert expected values — cite the test case and expected value/tolerance");
      }
    }
  }

  if (kind === "feature") {
    const kids = list.filter((t) => t.parent_id === task.id);
    for (const k of kids) {
      if (k.status !== "done" && k.status !== "cancelled") {
        out.push(`sub-task not finished: ${k.id} ${k.kind ?? "task"} "${clip(k.title, 60)}" is ${k.status}`);
      }
    }
    if (kids.length && kids.every((k) => k.status === "cancelled")) out.push("every sub-task is cancelled — cancel the feature instead of marking it done");
  }
  return out;
}

/** Ids of every descendant of `id` (children, grandchildren…). */
export function descendantIds(list: BoardTask[], id: string): string[] {
  const out: string[] = [];
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const t of list) if (t.parent_id === cur && !out.includes(t.id)) { out.push(t.id); queue.push(t.id); }
  }
  return out;
}
