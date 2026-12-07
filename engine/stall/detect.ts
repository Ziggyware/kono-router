import { BULLET_RE, CLOSED_FENCE_RE, DELIBERATION_RE, ELISION_RE, INTENT_RE, PERMISSION_RE, PLAN_HEADING_RE, PROMISE_RE, TERMINAL_RE, WORK_VERB_RE, braceDelta, lastCodeBlock, previewLine, tailOf } from "./signals.ts";
import type { StallKind, StallOptions, StallVerdict } from "./signals.ts";

// ---------------------------------------------------------------------------
// detection
// ---------------------------------------------------------------------------

export function detectStall(text: string, options: StallOptions = {}): StallVerdict {
  const raw = typeof text === "string" ? text : "";
  const trimmed = raw.trim();
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  const lastLine = lines.length > 0 ? lines[lines.length - 1] : "";
  const tail = trimmed.slice(-320);
  const reasons: string[] = [];
  let kind: StallKind = "none";
  let confidence = 0;

  const bump = (k: StallKind, c: number, reason: string): void => {
    if (c > confidence) {
      confidence = c;
      kind = k;
    }
    reasons.push(reason);
  };

  const fences = (raw.match(/```/g) ?? []).length;
  const unterminatedFence = fences % 2 === 1;
  const code = lastCodeBlock(raw);
  const delta = code.length > 0 ? braceDelta(code) : 0;
  const elided = code.length > 0 && ELISION_RE.test(code);
  // A promise to finish is itself a statement that the artifact is unfinished,
  // so it counts as incompleteness even when the fragment is syntactically
  // closed — the reported case where the code compiles but the file is a stub.
  const promised = PROMISE_RE.test(tail);
  const partialArtifact = unterminatedFence || (code.length >= 80 && delta > 0) || elided || promised;
  const closedFence = CLOSED_FENCE_RE.test(raw);
  const bulletCount = lines.filter((l) => BULLET_RE.test(l)).length;
  const wantsArtifact = options.wantsArtifact ?? false;
  const planOnly = wantsArtifact &&
    !closedFence &&
    (bulletCount >= 2 || (lines.length > 1 && PLAN_HEADING_RE.test(lines[0] ?? "")));
  const resumeFrom = code.length > 0 ? tailOf(code, 160) : tailOf(trimmed, 160);
  const verdict = (stalled: boolean, k: StallKind, c: number): StallVerdict => ({
    stalled,
    kind: k,
    confidence: Math.round(c * 100) / 100,
    reasons,
    lastLine: previewLine(lastLine),
    planOnly,
    unterminatedFence,
    partialArtifact,
    resumeFrom,
  });

  if (!trimmed) {
    if (options.finish === "length") {
      reasons.push("upstream finished at its token limit");
      return verdict(true, "truncated", 0.9);
    }
    return verdict(false, "none", 0);
  }

  // ---- hard signals, independent of what the answer says -------------------
  if (unterminatedFence) bump("truncated", 0.95, "a code fence was opened and never closed");
  if (options.finish === "length") bump("truncated", 0.9, "upstream finished at its token limit");

  // ---- the artifact itself is incomplete -----------------------------------
  // These count even when the fence is closed: a fragment followed by a
  // promise is not an artifact, and a block that stops mid-scope is truncated
  // whatever the provider reported.
  if (wantsArtifact || code.length > 0) {
    if (code.length >= 80 && delta > 0) {
      bump("truncated", 0.85, `the last code block stops mid-scope (${delta} unclosed brace(s))`);
    }
    if (elided) {
      bump("elided", 0.9, "the code block contains an elision marker instead of code");
    }
    if (promised) {
      bump("promise", 0.88, `the answer promises the rest instead of emitting it: "${previewLine(tail)}"`);
    }
  }

  // ---- the plan-only pause -------------------------------------------------
  // Everything below is about the *end* of the answer, and is suppressed once a
  // finished artifact is present: "here is the file, let me know if…" is done.
  if (!closedFence) {
    // A trailing colon, a permission question, or an announcement only count
    // when a pause is plausible: an artifact was asked for, the answer is short,
    // or it visibly stops on a colon.
    const pauseProne = wantsArtifact || trimmed.length < 600 || /[:：]\s*$/.test(trimmed);

    if (pauseProne && PERMISSION_RE.test(tail) && (wantsArtifact || trimmed.length < 400)) {
      bump("permission", 0.8, "the answer asks for permission instead of finishing");
    }

    const announces = lastLine.length > 0 &&
      INTENT_RE.test(lastLine) &&
      WORK_VERB_RE.test(lastLine);
    if (pauseProne && announces) {
      const openEnded = /[:：]\s*$/.test(lastLine) || /(?:\.\.\.|…)\s*$/.test(lastLine);
      const abrupt = !TERMINAL_RE.test(lastLine);
      bump(
        "intent",
        openEnded ? 0.92 : abrupt ? 0.85 : 0.72,
        `the answer ends by announcing more work: "${previewLine(lastLine)}"`,
      );
    }

    if (pauseProne && /[:：]\s*$/.test(trimmed) && lastLine.length <= 120) {
      bump("colon", 0.75, "the answer ends on a colon with nothing after it");
    }

    if (pauseProne && planOnly) {
      bump("plan", 0.8, "the answer is a plan (bullets or a heading) with no artifact");
    }

    // The workspace debate: the answer ends by weighing whether to use the
    // workspace or describing the writes it has not done. Only the closing
    // lines count, so a passing mention mid-answer is not a stall.
    // One guard against false positives: the close must be about the working
    // surface itself (workspace, files, tools, a plan), not any open question.
    const closeLines = lines.slice(-2).join(" ");
    const aboutWork = /\b(?:workspace|work\s*space|files?|fs_[a-z]+|agent_team|tools?|the\s+plan)\b/i.test(closeLines);
    if (pauseProne && aboutWork && DELIBERATION_RE.test(closeLines) && !/```/.test(trimmed)) {
      bump("deliberation", 0.82, `the answer ends deliberating instead of working: "${previewLine(lastLine)}"`);
    }

    // A plan that is *also* an announcement is the reported shape; make sure it
    // clears the threshold even when the last line is mild.
    if (planOnly && announces) confidence = Math.max(confidence, 0.85);
  } else if (wantsArtifact && partialArtifact) {
    // A closed fence is normally proof of delivery. Not when the artifact is a
    // fragment: say so, so the caller still knows the answer is incomplete.
    confidence = Math.max(confidence, 0.8);
    if (kind === "none") kind = "truncated";
  }

  return verdict(confidence >= 0.6, kind, confidence);
}
