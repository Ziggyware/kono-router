import { embed } from "../toolbox/vec.ts";

// ---------------------------------------------------------------------------
// 1. TASK CONTEXT — a small, stable, deterministic class set
// ---------------------------------------------------------------------------

export const TASK_CLASSES = [
  "chat",
  "qa",
  "code",
  "math",
  "tool",
  "vision",
  "json",
  "reasoning",
  "multilingual",
  "longform",
  "summarize",
  "creative",
] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];

export interface TaskFeatures {
  chars: number;
  words: number;
  hasTools: boolean;
  toolIntent: boolean;
  imageParts: number;
  codeFence: boolean;
  codeTokens: number;
  mathTokens: number;
  jsonIntent: boolean;
  reasoningTokens: number;
  summarizeIntent: boolean;
  creativeIntent: boolean;
  question: boolean;
  language: string;
}

export interface TaskContext {
  taskClass: TaskClass;
  features: TaskFeatures;
  /** Nearest embed centroid among the soft classes, when rules did not fire. */
  centroid: { taskClass: TaskClass; score: number } | null;
}

interface MessageLike {
  role: string;
  content: unknown;
}

function messageText(messages: MessageLike[]): { text: string; imageParts: number } {
  const parts: string[] = [];
  let imageParts = 0;
  for (const m of messages) {
    if (typeof m.content === "string") parts.push(m.content);
    else if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
        else if (b.type === "image_url" || b.type === "image" || b.type === "input_image") imageParts++;
      }
    }
  }
  return { text: parts.join("\n"), imageParts };
}

const LANG_STOPS: Record<string, string[]> = {
  es: [" el ", " la ", " los ", " las ", " una ", " gracias ", " hola ", " por favor "],
  fr: [" le ", " la ", " les ", " des ", " une ", " merci ", " bonjour ", " s'il "],
  de: [" der ", " die ", " das ", " und ", " ist ", " ich ", " nicht ", " danke "],
  pt: [" o ", " a ", " os ", " as ", " um ", " obrigado ", " olá ", " por favor "],
  it: [" il ", " lo ", " gli ", " una ", " grazie ", " ciao ", " per favore "],
};

export function detectLanguage(text: string): string {
  if (/[\u4e00-\u9fff]/.test(text)) return "zh";
  if (/[\u3040-\u30ff]/.test(text)) return "ja";
  if (/[\uac00-\ud7a3]/.test(text)) return "ko";
  if (/[\u0400-\u04ff]/.test(text)) return "ru";
  if (/[\u0600-\u06ff]/.test(text)) return "ar";
  const padded = ` ${text.toLowerCase()} `;
  let best = "en";
  let bestHits = 0;
  for (const [lang, stops] of Object.entries(LANG_STOPS)) {
    const hits = stops.reduce((n, s) => n + (padded.includes(s) ? 1 : 0), 0);
    if (hits > bestHits) {
      bestHits = hits;
      best = lang;
    }
  }
  return bestHits >= 2 ? best : "en";
}

const CENTROID_SEEDS: Partial<Record<TaskClass, string>> = {
  chat: "hello hi there how are you thanks bye good morning what's up",
  qa: "what is the capital of france who wrote hamlet when did the war end how many people live in",
  summarize: "summarize this article give me the key points tl dr condense the following text",
  creative: "write a story poem song rap joke about a dragon in the style of",
  multilingual: "translate this to spanish french german say in another language meaning of this word",
  longform: "write a detailed comprehensive essay report analysis covering history causes effects and outlook",
  reasoning: "prove that show step by step therefore deduce logically implies contradiction theorem",
  math: "compute calculate integral derivative equation solve for x percent of total sum",
  code: "function bug error compile typescript javascript python code review refactor",
  json: "return json object schema fields parse serialize structured output",
};

let centroidCache: Array<{ taskClass: TaskClass; vec: Float32Array }> | null = null;
function centroids(): Array<{ taskClass: TaskClass; vec: Float32Array }> {
  if (centroidCache) return centroidCache;
  centroidCache = Object.entries(CENTROID_SEEDS).map(([taskClass, seed]) => ({
    taskClass: taskClass as TaskClass,
    vec: embed(seed),
  }));
  return centroidCache;
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return dot; // embed() returns unit vectors
}

export function nearestCentroid(text: string): { taskClass: TaskClass; score: number } | null {
  if (!text.trim()) return null;
  const vec = embed(text);
  let best: { taskClass: TaskClass; score: number } | null = null;
  for (const c of centroids()) {
    const score = cosine(vec, c.vec);
    if (!best || score > best.score) best = { taskClass: c.taskClass, score: Number(score.toFixed(4)) };
  }
  return best;
}

/** Deterministic request → task class. Strong structural signals win first;
 *  the embed centroid only arbitrates the soft residue, so classes stay
 *  stable under paraphrase of the same intent. */
export function classifyTask(input: {
  messages: MessageLike[];
  hasTools?: boolean;
  toolChoice?: unknown;
  responseFormat?: unknown;
  reasoningEffort?: string;
}): TaskContext {
  const { text, imageParts } = messageText(input.messages);
  const lower = text.toLowerCase();
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  const codeFence = /```/.test(text);
  const codeTokens = (lower.match(/\b(function|const|class|import|def|return|async|await|bug|error|compile|typescript|javascript|python|rust|sql|api|endpoint|refactor)\b/g) ?? []).length;
  const mathTokens = (lower.match(/\b(compute|calculate|integral|derivative|equation|solve|percent|probability|sqrt|theorem|eigenvalue|sum of|product of)\b/g) ?? []).length +
    (/\d+\s*[-+*/^=]\s*\d+/.test(text) ? 2 : 0);
  const reasoningTokens = (lower.match(/\b(prove|proof|theorem|lemma|deduce|derive|step[- ]by[- ]step|logically|implies|contradiction|bayesian)\b/g) ?? []).length;
  const toolIntent = /\b(use|call|run|fetch|search|look up|check|read|write|save|remember|recall|schedule|send|download|open)\b[^.]{0,40}\b(tool|web|internet|file|memory|search|url|website|database)\b/i.test(text) ||
    input.toolChoice === "required" || input.toolChoice === "any";
  const rf = input.responseFormat as Record<string, unknown> | undefined;
  const jsonIntent = Boolean(rf && (rf.type === "json_object" || rf.type === "json_schema")) ||
    /\b(return|respond|output|reply|give|format)\b[^.]{0,30}\bjson\b/i.test(text) || /\bjson schema\b/i.test(text);
  const summarizeIntent = /\b(summarize|summarise|summary of|key points|tl;?dr|condense)\b/i.test(text);
  const creativeIntent = /\b(write|compose| invent)\b[^.]{0,30}\b(story|poem|song|rap|joke|haiku|limerick|screenplay)\b/i.test(text);
  const language = detectLanguage(text);
  const features: TaskFeatures = {
    chars: text.length,
    words,
    hasTools: Boolean(input.hasTools),
    toolIntent,
    imageParts,
    codeFence,
    codeTokens,
    mathTokens,
    jsonIntent,
    reasoningTokens,
    summarizeIntent,
    creativeIntent,
    question: /\?\s*$/.test(text.trim()) || /^(what|who|when|where|why|how|which|is|are|do|does|can)\b/i.test(text.trim()),
    language,
  };

  let taskClass: TaskClass | null = null;
  if (imageParts > 0) taskClass = "vision";
  else if (codeFence || codeTokens >= 3) taskClass = "code";
  else if (toolIntent) taskClass = "tool";
  else if (mathTokens >= 2) taskClass = "math";
  else if (jsonIntent) taskClass = "json";
  else if (reasoningTokens >= 2 || input.reasoningEffort === "high" || input.reasoningEffort === "xhigh" || input.reasoningEffort === "max") taskClass = "reasoning";
  else if (summarizeIntent) taskClass = "summarize";
  else if (creativeIntent) taskClass = "creative";
  else if (codeTokens >= 1) taskClass = "code";
  else if (mathTokens >= 1) taskClass = "math";
  else if (language !== "en") taskClass = "multilingual";

  let centroid: TaskContext["centroid"] = null;
  if (!taskClass) {
    centroid = nearestCentroid(text);
    if (features.chars > 1800) taskClass = "longform";
    else if (centroid && centroid.score >= 0.15 && centroid.taskClass !== "code" && centroid.taskClass !== "math" && centroid.taskClass !== "json") {
      taskClass = centroid.taskClass;
    } else taskClass = features.question ? "qa" : "chat";
  }
  return { taskClass, features, centroid };
}

/** Classes for which an independent verifier exists in the router today:
 *  math → the deterministic calculate evaluator; json → JSON-schema
 *  validation; tool → schema-valid tool-call grading; code → only when the
 *  caller supplies sandbox tests. */
export const VERIFIER_KINDS: Record<string, string> = {
  math: "calculate",
  json: "json_schema",
  tool: "tool_schema",
  code: "sandbox_tests",
};

export function failureSignature(kind: string, detail = ""): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9_:-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
  const d = clean(detail);
  return d ? `${clean(kind)}:${d}` : clean(kind);
}

export const LESSON_CORRECTIONS: Record<string, string> = {
  verifier_math_mismatch: "Recompute every arithmetic step with the calculate tool and state only the verified result.",
  verifier_json_invalid: "Return exactly one JSON value that validates against the requested schema — no prose, no fences.",
  verifier_json_parse: "Return exactly one JSON value that validates against the requested schema — no prose, no fences.",
  tool_invalid_schema: "Call tools only with arguments that match the declared schema exactly; check required fields before calling.",
  tool_not_declared: "Call only tools that are declared for this request; never invent a tool name.",
  feedback_thumbs_down: "The previous approach was rated down for this task class: be more careful, verify before answering, and keep the answer focused.",
  completion_error: "Prefer the simplest reliable path: answer directly, avoid speculative tool calls, and verify the final result.",
  // --- Compounding Browser ESM / TSX / ws_check lessons ---
  preview_module_cjs: "Pin esm.sh imports in an <script type=\"importmap\"> with ?external=react,react-dom (e.g. \"https://esm.sh/some-react-lib@1.2.3?external=react,react-dom\") so sub-dependencies share one ESM instance and never emit CommonJS require(). Do not import three.js: write raw WebGL2 instead.",
  preview_jsx_ts_syntax: "Never rewrite TSX/JSX to React.createElement or abandon the framework: either use JSDoc types (/** @type {...} */) in plain .js modules, or set data-presets=\"react,typescript\" on <script type=\"text/babel\" data-type=\"module\">.",
  ws_check_html_script: "Never put TypeScript syntax (: Type, as Type, non-null !) inside a raw HTML <script type=\"module\"> — browsers reject TS tokens at runtime. Use JSDoc comments (/** @type {HTMLElement | null} */) to satisfy ws_check without breaking the browser.",
};

export function correctionFor(signature: string): string {
  for (const [prefix, text] of Object.entries(LESSON_CORRECTIONS)) {
    if (signature.startsWith(prefix)) return text;
  }
  return "Verify the result before answering and prefer the simplest reliable path.";
}
