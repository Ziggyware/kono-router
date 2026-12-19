// Task-quality guidance: creation-time lint and suggestions so tasks come
// out specific, testable, and right-sized for sub-tasking.
//
// The heuristics encode current best practice from the agile requirements
// literature, each rule naming the principle it enforces:
// - SMART goals (Specific, Measurable, Achievable, Relevant, Time-boxed) —
//   tasks state an observable outcome, not a verb ("fix stuff" fails S+M).
// - INVEST (Wake, 2003): Independent, Negotiable, Valuable, Estimable,
//   Small, Testable — "Small" is the most violated: if the criteria sprawl
//   past ~5, the task is several tasks and should become sub-tasks.
// - Acceptance criteria as pass/fail observable outcomes: outcome not
//   implementation, measurable where it matters (never "fast"/"easy"/
//   "works well"), happy + failure paths, Given/When/Then (BDD/Gherkin)
//   for state-dependent behaviour and a plain checklist for rules.
// - Definition of Ready vs Definition of Done: criteria are written before
//   the work starts (creation time, right here); the board's completion
//   gates are the DoD and stay separate — suggestions here are never
//   auto-inserted, because every added criterion is later gated on real
//   evidence.
//
// Lints are advisory (warnings + suggestions in the add/update response);
// they never block a call. Heuristics stay high-signal: few rules, each
// with a rewrite hint, per the research on lint-fatigue.
// deno-lint-ignore-file no-explicit-any

export interface TaskQuality {
  /** 0-100 heuristic score: 100 = specific, measurable, right-sized. */
  score: number;
  /** Actionable warnings, each naming the principle and the fix. */
  warnings: string[];
  /** Ready-to-paste acceptance lines (observable, pass/fail). Never
   *  auto-inserted: added criteria gate completion on real evidence. */
  suggested_acceptance: string[];
}

/** Title is only a vague verb plus a generic object: names no outcome. */
const VAGUE_TITLE_RE =
  /^(?:please\s+)?(?:fix|update|improve|handle|work on|do|make|clean(?: up)?|polish|tweak|adjust|refactor|investigate|check|look at|sort out|deal with|address|resolve|misc(?:ellaneous)?|various|stuff|things?|bugs?|issues?|tasks?)(?:\s+(?:the\s+)?(?:stuff|things?|codebase|code|it|bug|bugs|issues?|tasks?|misc(?:ellaneous)?|bits?|better|nicer|faster|cleaner|worse|something|everything|anything))*[\s.!]*$/i;

/** Criterion claims nothing observable: placeholder or unmeasured adjective. */
const VAGUE_CRITERION_RE =
  /^(?:it |this |that )?(?:works?(?: well| fine)?|is (?:good|fine|nice|great|better|solid|robust|clean|simple|easy|fast|quick|intuitive|user friendly|seamless|ok|okay)|looks? good|should work|done|completed|fine|good|better|improved)[\s.!]*$/i;

/** Vague adjectives that must be replaced by a number or named state. */
const UNMEASURED_ADJECTIVE_RE =
  /\b(?:fast|faster|quick(?:ly)?|slow|easy|easily|simple|clean(?:ly)?|nice|good|great|better|smooth(?:ly)?|robust|stable|user friendly|intuitive|seamless|high quality|well|properly|correctly)\b/i;

/** An observable anchor: a number, unit, test/command, artifact, quoted
 *  value, expected-value shape, or Given/When/Then structure. */
const OBSERVABLE_RE = new RegExp(
  "\\d|%|±|≈|[=<>]\\s*-?\\d|`[^`]+`|" +
    "\\b(?:test\\w*|assert\\w*|expect\\w*|pass(?:ed|es|ing)?|fail\\w*|exit code|returns?|shows?|displays?|creates?|deletes?|rejects?|accepts?|records?|logs?|measures?|equals?|within|tolerance|before\\/after|given|when|then|error message|status \\d{3})\\b|" +
    "[\\w.-]+\\.[a-z]{1,4}\\b|/[\\w./-]+",
  "i",
);

/** Path-ish tokens: 2+ in a title means the title is a file list. */
const FILE_TOKEN_RE = /(?:[\w.-]+\/)+[\w.-]+|\b[\w-]+\.(?:ts|tsx|js|mjs|jsx|json|md|vert|frag|glsl|wgsl|css|html|py|rs|go|rb)\b/gi;
const fileTokens = (s: string): number => (s.match(FILE_TOKEN_RE) ?? []).length;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** Placeholder-shaped evidence/criteria words count as no information. */
export function isVagueCriterion(criterion: string): boolean {
  const c = criterion.trim();
  return !c || VAGUE_CRITERION_RE.test(c);
}

export function isVagueTitle(title: string): boolean {
  return VAGUE_TITLE_RE.test(title.trim());
}

function observableCriterion(criterion: string): boolean {
  if (isVagueCriterion(criterion)) return false;
  if (OBSERVABLE_RE.test(criterion)) return true;
  // A measured claim without adjectives is fine; an adjective with no
  // anchor ("the UI is fast") is exactly what must be rewritten.
  return !UNMEASURED_ADJECTIVE_RE.test(criterion);
}

/** Ready-to-paste acceptance lines for a task, phrased as observable
 *  pass/fail outcomes (Given/When/Then where behaviour depends on state). */
export function suggestAcceptance(input: {
  title: string;
  kind?: string;
  traits?: readonly string[];
}): string[] {
  const name = clip(input.title.replace(/\s+/g, " ").trim(), 80);
  const t = input.title.toLowerCase();
  const calc = (input.traits ?? []).includes("calc");
  if (input.kind === "test" || /\btests?\b/.test(t)) {
    return [
      `Test run for "${name}" reports the expected cases passing (suite, N passed, 0 failed)`,
      `The failure case that motivated this has a named test asserting its expected value`,
      ...(calc ? [`Each calculated case asserts its expected value with tolerance and units`] : []),
    ];
  }
  if (input.kind === "implement" || /\b(?:add|build|create|write|implement|support)\b/.test(t)) {
    return [
      `"${name}" lands in named files/functions and matches the design`,
      `Given <precondition>, when <the new behaviour runs>, then <observable outcome> — one line per behaviour, incl. the failure path`,
    ];
  }
  if (input.kind === "scope" || /\bscope\b/.test(t)) {
    return [`Scope of "${name}" written down: inputs, outputs, boundaries and what is out of scope`];
  }
  if (input.kind === "design" || /\bdesign\b/.test(t)) {
    return [`Design of "${name}" recorded: modules/files, data model and interfaces`];
  }
  return [
    `"${name}" is proven by a reproducible check: test name, command output, or before/after value`,
    `Given <context>, when <the change runs>, then <observable outcome> — including what happens on bad input`,
  ];
}

export interface QualityInput {
  title: string;
  notes?: string;
  acceptance?: readonly string[];
  kind?: string;
  traits?: readonly string[];
  /** Feature adds carry concrete criteria on their phase sub-tasks. */
  featurePhases?: boolean;
}

/** Advisory creation-time quality report. Never blocks; never inserts. */
export function assessTaskQuality(input: QualityInput): TaskQuality {
  const warnings: string[] = [];
  let score = 100;
  const acceptance = input.acceptance ?? [];
  const featurePhases = input.featurePhases ?? input.kind === "feature";

  if (isVagueTitle(input.title)) {
    score -= 30;
    warnings.push(
      `title names no observable outcome (SMART: Specific + Measurable) — say what changes and how it is proven, e.g. "Fix X so that Y" instead of "${clip(input.title, 40)}"`,
    );
  }

  // Breadth in the title itself: a paragraph-sized title or a file list
  // makes one task read as the whole project (INVEST: Small + one outcome).
  if (input.title.length > 120) {
    score -= 10;
    warnings.push(
      `title is ${input.title.length} chars — one line naming the outcome keeps the task specific; move file lists and spec detail to notes or sub-tasks`,
    );
  }
  if (input.title.split(/\s+/).length > 16) {
    score -= 5;
    warnings.push(
      "title is wordy — name the outcome in ≤12 words (drop filler like \"properly/robust/comprehensive\" and stop after the outcome; detail belongs in notes)",
    );
  }
  if (fileTokens(input.title) >= 2) {
    score -= 15;
    warnings.push(
      "title lists files/paths — keep the title to the outcome and move the file list to notes (one outcome per task, not one task per file list)",
    );
  }

  if (!featurePhases && acceptance.length === 0) {
    score -= 25;
    warnings.push(
      "no acceptance criteria: the task has no Definition of Ready (INVEST: Testable) — add 1-3 \"acceptance: …\" lines naming observable proof before work starts",
    );
  }

  const vague = acceptance.filter((c) => isVagueCriterion(c));
  const unmeasured = acceptance.filter((c) =>
    !isVagueCriterion(c) && !observableCriterion(c) && UNMEASURED_ADJECTIVE_RE.test(c)
  );
  if (vague.length) {
    score -= 15 * Math.min(vague.length, 3);
    warnings.push(
      `acceptance criterion ${JSON.stringify(clip(vague[0], 40))} states no pass/fail outcome — name the value, test, file, or observable behaviour that proves it (Given/When/Then)`,
    );
  }
  if (unmeasured.length) {
    score -= 10 * Math.min(unmeasured.length, 2);
    warnings.push(
      `acceptance criterion ${JSON.stringify(clip(unmeasured[0], 40))} uses an unmeasured adjective — swap it for a number, limit, or named state ("under 2s" not "fast")`,
    );
  }

  // One observable outcome per line: a criterion with several
  // sentence-final claims bundles outcomes into an unfalsifiable blob
  // (each line should be its own pass/fail check).
  const compound = acceptance.find((c) =>
    c.split(/[.!?]+\s+/).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 3).length >= 2
  );
  if (compound) {
    score -= 10;
    warnings.push(
      `acceptance criterion ${JSON.stringify(clip(compound, 40))} bundles several outcomes — one observable outcome per line (each line its own pass/fail check, or split the task into sub-tasks)`,
    );
  }

  if (acceptance.length > 5) {
    score -= 15;
    warnings.push(
      `${acceptance.length} acceptance criteria suggest several outcomes (INVEST: Small) — split into sub-tasks (kind=feature or parent=<id> subtasks) so parts complete independently; 3-5 criteria per task is the norm`,
    );
  }

  const suggested = !featurePhases && (acceptance.length === 0 || vague.length + unmeasured.length > 0)
    ? suggestAcceptance({ title: input.title, kind: input.kind, traits: input.traits }).slice(0, 3)
    : [];

  return { score: Math.max(0, score), warnings, suggested_acceptance: suggested };
}
