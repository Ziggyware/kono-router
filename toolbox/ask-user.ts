// ask_user — ask the user a structured question and wait for the answer.
//
// Wait-for-human (Packet A): when the caller opts in (`kono_ask_user:
// true`, sent by the dashboard) on a streaming chat turn, the stream loop
// holds this call instead of executing it: the question is persisted
// (routes/chat/ask-user-gate.ts), shown as a tappable card, and the run
// suspends until the user answers, skips, or the question times out
// (default 300s). The tool result then carries the real outcome
// ({answered:true, answer} / {skipped:true} / {timed_out:true}).
//
// Without the opt-in (API clients, buffered turns, direct
// POST /v1/tools/execute) there is no live card to answer, so `run()`
// keeps the honest record-only contract: it records the question and
// returns at once with `answer: null`; the model must also ask in its
// reply text and wait for the user's next message. Never mistake that
// acknowledgement for a reply.

import type { Json, ToolSpec } from "./types.ts";

export const ASK_USER_QUESTION_MAX = 2000;
export const ASK_USER_OPTIONS_MAX = 8;
export const ASK_USER_OPTION_MAX = 200;

export type AskUserKind = "choice" | "confirm" | "free_text";

export interface AskUserArgs {
  question: string;
  options?: string[];
  kind?: AskUserKind;
}

export interface AskUserAck extends Record<string, unknown> {
  recorded: true;
  question: string;
  options: string[];
  kind: AskUserKind;
  /** Always null: no human answer is attached to this result. */
  answer: null;
  note: string;
}

const KINDS: ReadonlySet<string> = new Set(["choice", "confirm", "free_text"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validate + normalize ask_user arguments. Throws on anything the model
 * must self-correct (missing/oversized question, non-string options, bad
 * kind); drops empty option strings as noise. Pure — shared by the tool
 * `run()` and the dashboard derivation (which uses the tolerant twin,
 * `parseAskUserArgs`, in ui/chat-render-questions.js).
 */
export function normalizeAskUserArgs(args: unknown): AskUserArgs {
  if (!isRecord(args)) throw new Error("ask_user requires an arguments object");
  const question = args.question;
  if (typeof question !== "string" || !question.trim()) {
    throw new Error("ask_user requires a non-empty \"question\" string");
  }
  if (question.length > ASK_USER_QUESTION_MAX) {
    throw new Error(
      `ask_user "question" must be at most ${ASK_USER_QUESTION_MAX} characters`,
    );
  }
  let options: string[] | undefined;
  if (args.options !== undefined) {
    if (!Array.isArray(args.options)) {
      throw new Error("ask_user \"options\" must be an array of strings");
    }
    if (args.options.length > ASK_USER_OPTIONS_MAX) {
      throw new Error(
        `ask_user "options" must have at most ${ASK_USER_OPTIONS_MAX} entries`,
      );
    }
    options = [];
    for (const opt of args.options) {
      if (typeof opt !== "string") {
        throw new Error("ask_user \"options\" entries must be strings");
      }
      if (opt.length > ASK_USER_OPTION_MAX) {
        throw new Error(
          `ask_user options must each be at most ${ASK_USER_OPTION_MAX} characters`,
        );
      }
      if (opt.trim()) options.push(opt);
    }
    if (options.length === 0) options = undefined;
  }
  let kind: AskUserKind | undefined;
  if (args.kind !== undefined) {
    if (typeof args.kind !== "string" || !KINDS.has(args.kind)) {
      throw new Error("ask_user \"kind\" must be \"choice\", \"confirm\" or \"free_text\"");
    }
    kind = args.kind as AskUserKind;
  }
  return {
    question,
    ...(options ? { options } : {}),
    kind: kind ?? (options ? "choice" : "free_text"),
  };
}

/** The acknowledgement `run()` returns: recorded, never answered. */
export function askUserAck(normalized: AskUserArgs): AskUserAck {
  return {
    recorded: true,
    question: normalized.question,
    options: normalized.options ?? [],
    kind: normalized.kind ?? (normalized.options ? "choice" : "free_text"),
    answer: null,
    note:
      "Recorded only — the user has NOT answered yet. Ask this question in your reply text as well and wait for the user's next message. Do not treat this result as the user's answer.",
  };
}

export const askUserTool: ToolSpec = {
  name: "ask_user",
  kind: "task",
  deterministic: true,
  description:
    "Ask the user a structured question when you genuinely cannot proceed without their input (a choice between options, a confirmation, or free-text information). In the dashboard this suspends the run and shows a tappable question card; the result carries the user's actual answer, or an explicit skipped/timed_out outcome — plan around a non-answer, never treat it as approval. Where no live card exists the result is a record-only acknowledgement with answer null: then ask the same question in your reply text and wait for the user's next message.",
  parameters: {
    type: "object",
    properties: {
      question: {
        type: "string",
        maxLength: ASK_USER_QUESTION_MAX,
        description: "The question, as the user will read it.",
      },
      options: {
        type: "array",
        maxItems: ASK_USER_OPTIONS_MAX,
        items: { type: "string", maxLength: ASK_USER_OPTION_MAX },
        description: "Tappable answer options (at most 8) shown on the question card; the user may also type a free-text answer or skip. Omit for a free-text question.",
      },
      kind: {
        type: "string",
        enum: ["choice", "confirm", "free_text"],
        description: "choice: pick one of options. confirm: yes/no decision. free_text: open reply.",
      },
    },
    required: ["question"],
    additionalProperties: false,
  },
  run: async (args: Json) => askUserAck(normalizeAskUserArgs(args)),
};

export const askUserTools: ToolSpec[] = [askUserTool];
