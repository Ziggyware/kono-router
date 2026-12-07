/** Anti-pause / stall detection public API — see engine/stall/*.ts. */

// engine/stall.ts — anti-pause: detect an answer that *announces* the work
// instead of doing it, and turn that into one more bounded round.
//
// Two failure shapes are covered, because free-tier models produce both:
//
// 1. THE PLAN-ONLY PAUSE. The model writes a plan, ends on "Let me write the
//    code now.", and stops with finish_reason "stop". Nothing errored, so
//    nothing retried; the build gate never fired because the workspace was
//    never touched.
//
// 2. THE ARTIFACT PROMISE. The model emits a *fragment* of the artifact and then
//    narrates its own continuation, either inside the code block or right after
//    it:
//
//      (The full, complete HTML artifact will be constructed now, including the
//       rest of the logic, animation loop, and control bindings, and written to
//       the file.)
//
//    The fence may be closed, the finish_reason may be "stop", and the answer
//    still contains no artifact. A promise is not output.
//
// The detector is deliberately narrow, because a false positive costs a round
// and appends unwanted text:
//
//   - the signal must be at the *end* of the answer (its last non-empty line,
//     its last code block, or its closing parenthetical),
//   - "announcement" means a first-person future action with a work verb, a
//     trailing colon, a permission question, a token limit reached mid-sentence,
//     a future-passive promise about the artifact, an elision marker, or a code
//     block whose braces do not balance — not merely a long answer that ends in
//     a period,
//   - and once a *finished* artifact is present, the softer rules switch off.
//
// Everything here is pure: no Deno or Node globals, no I/O, no clock. The route
// decides *whether* to spend a round; this module decides *what the answer looks
// like*, *what to say next*, and *how much output budget the request deserves*.

export type StallKind =
  | "none"
  | "intent"
  | "permission"
  | "truncated"
  | "promise"
  | "elided"
  | "plan"
  | "colon"
  | "deliberation";

export interface StallOptions {
  /** Upstream finish_reason for this generation. "length" is a hard signal. */
  finish?: string;
  /** The plane owns tools for this request. */
  hasTools?: boolean;
  /** The request asked for an artifact (code, file, app, page, script). */
  wantsArtifact?: boolean;
}

export interface StallVerdict {
  stalled: boolean;
  kind: StallKind;
  /** 0..1; >= 0.6 is the router's threshold. */
  confidence: number;
  reasons: string[];
  /** Last non-empty line, truncated — what the model actually said last. */
  lastLine: string;
  /** The answer is a plan (bullets or a heading) with no artifact. */
  planOnly: boolean;
  /** A code fence was opened and never closed. */
  unterminatedFence: boolean;
  /** The artifact itself is incomplete: unbalanced braces or an elision. */
  partialArtifact: boolean;
  /** Tail of the emitted artifact, so a continuation can resume instead of
   *  restarting from the top. */
  resumeFrom: string;
}

export interface StallState {
  /** Continuations already spent on this request. */
  continuations: number;
}

export interface StallTurnOptions {
  hasTools?: boolean;
  wantsArtifact?: boolean;
  maxContinuations?: number;
  /** Force a tool call on the first continuation (default true when both
   *  `hasTools` and `wantsArtifact` are set). */
  allowToolForce?: boolean;
}

export interface StallTurn {
  round: number;
  nudge: string;
  /** Set when this continuation should force the model to act. */
  toolChoice?: "required";
}

// ---------------------------------------------------------------------------
// signals
// ---------------------------------------------------------------------------

/** First-person future action: "let me …", "I'll …", "next I'll …". */
export const INTENT_RE =
  /^(?:ok(?:ay)?[,.:!]?\s*|so[,.]?\s+|right[,.:]?\s+|now[,.:]?\s+|and\s+|then\s+|next[,.:]?\s+|first[,.:]?\s+)?(?:let me|let'?s|i'?ll|i will|i'?m going to|i am going to|i'?m gonna|time to|next up|back to)\b/i;

/** A verb that means "produce something", so "let me explain" is not a stall. */
export const WORK_VERB_RE =
  /\b(write|writing|build|building|create|creating|make|making|implement|implementing|add|adding|set\s?up|setting\s?up|generate|generating|refactor|refactoring|fix|fixing|run|running|wire|wiring|continue|continuing|start|starting|produce|producing|draft|drafting|code|coding|assemble|assembling|scaffold|scaffolding|put\s+together|finish|finishing|update|updating|edit|editing|apply|applying)\b/i;

export const PERMISSION_RE =
  /(?:shall|should|would|do)\s+(?:i|we|you)\b[^.?!]{0,80}\?|\bwant\s+me\s+to\b[^.?!]{0,80}\?|\blet\s+me\s+know\s+(?:if|when|whether)\b|\bsay\s+the\s+word\b|\bshall\s+i\s+(?:proceed|continue|go\s+ahead)\b/i;

/** The reported failure shape: the model spends its turn deciding whether the
 *  workspace is the right place to work, or describing the file writes it is
 *  about to perform, instead of opening a file and doing it. Deliberation is a
 *  pause like any other — the router answers it with the same bounded round. */
export const DELIBERATION_RE =
  /\b(?:should|do)\s+(?:i|we)\s+(?:use|write|create|edit|build|put|touch|go\s+with)\b|\bwhether\s+(?:to|i\s+(?:should|need\s+to))\b|\bneed\s+to\s+(?:decide|figure\s+out|consider)\b|\b(?:think|consider)\s+(?:about\s+)?(?:whether|if)\s+(?:to|i)\b|\bbefore\s+(?:i|writing|editing|starting|touching)\b|\bthe\s+(?:right|best)\s+(?:move|approach|place)\s+(?:here|is)\b|\bi(?:'m|\s+am)\s+weighing\b/i;

export const BULLET_RE = /^\s*(?:[-*•]|\d{1,2}[.)])\s+\S/;

export const PLAN_HEADING_RE =
  /^(?:here'?s\s+(?:my|the)\s+plan|my\s+plan|plan|steps|approach|let\s+me\s+build|let\s+me\s+start|i'?ll\s+build|what\s+i'?ll\s+do|first,?\s+let\s+me)\b/i;

/** An answer that already delivered something does not need continuing. */
export const CLOSED_FENCE_RE = /```[\s\S]+?```/;

export const TERMINAL_RE = /[.!?`)\]}>"'…]$/;

/** Future-passive self-narration about the artifact, and other "later" markers. */
export const PROMISE_RE =
  /will\s+(?:\w+\s+){0,2}be\s+(?:constructed|written|generated|provided|completed|continued|added|included|appended|implemented)|to\s+be\s+continued|\(continuing\)|continuing\s+(?:in|on)\s+the\s+next|rest\s+of\s+the\s+(?:code|logic|file|implementation|artifact)/i;

/** "… and then I'll stop here" style placeholders inside an artifact. */
export const ELISION_RE =
  /\/\/\s*(?:\.\.\.|…)|#\s*(?:\.\.\.|…)\s*$|\/\*\s*(?:\.\.\.|…)\s*\*\/|<!--\s*(?:\.\.\.|…)\s*-->|\.\.\.\s*(?:rest\s+of|remaining)|\b(?:rest|remainder)\s+of\s+the\s+(?:code|logic|file|implementation)\b/i;

/** Requests that expect an artifact rather than an explanation. */
const ARTIFACT_RE =
  /\b(build|make|create|implement|write|generate|scaffold|code|program|app|application|page|component|script|file|function|class|module|site|game|demo|tool|endpoint|api|refactor|fix)\b|```|\.(?:html|css|js|ts|tsx|jsx|py|rs|go|json|md)\b/i;

export function previewLine(line: string, max = 160): string {
  const one = line.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/** True when the user asked for something to be produced, not just explained. */
export function wantsArtifactRequest(text: string): boolean {
  return ARTIFACT_RE.test(text ?? "");
}

/** The last fenced code block's body, or "" when there is none. */
export function lastCodeBlock(text: string): string {
  const re = /```[\w+.#-]*\r?\n([\s\S]*?)```/g;
  let body = "";
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) body = match[1];
  return body;
}

/** Strip comments and string literals so braces inside them are not counted.
 *  Cheap and non-greedy: a truncated template literal swallows its tail, which
 *  only ever makes the check *less* eager. */
function stripNonCode(code: string): string {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      while (i < n) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i++;
          break;
        }
        if (quote !== "`" && code[i] === "\n") break;
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Unclosed `{` minus unclosed `}`; > 0 means the block stopped mid-scope. */
export function braceDelta(code: string): number {
  let delta = 0;
  for (const ch of stripNonCode(code)) {
    if (ch === "{") delta++;
    else if (ch === "}") delta--;
  }
  return delta;
}

export function tailOf(text: string, max: number): string {
  const trimmed = text.trimEnd();
  return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max);
}
