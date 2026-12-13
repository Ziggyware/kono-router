// ask_user — record a structured question for the user.
//
// STEP-1 FINDING (Packet D): there is NO working wait-for-human mechanism
// for a registered builtin tool, so this tool does NOT wait for an answer.
// The only client-ownership marker is per-request: `partitionToolCalls`
// treats a call as the client's iff the caller declared the name in the
// request body's `tools` array (`routes/chat/setup.ts` → `clientToolNames`,
// `tool-plane/partition.ts`). The dashboard sends `tools:"auto"` (never an
// array), so nothing is ever the client's — and `ui/chat-complete.js`
// auto-answers ANY `m.tool_calls` via POST /v1/tools/execute before a
// human could tap anything (that file is 19 bytes under the 24 KB ceiling
// and cannot be touched by this packet). A registered `run()` therefore
// cannot block for a human: it records the question and returns at once.
//
// Honest contract of this tool, stated in its description so the model
// cannot mistake the result for a reply: the result confirms the question
// was recorded and carries `answer: null`. The model MUST also ask the
// question in its reply text and wait for the user's next message; the
// dashboard renders the recorded call post-hoc as a question card
// (ui/chat-render-questions.js), joined to any tool result by tool_call_id.
// Interactive answering (tappable options, Skip, free text) needs a
// follow-up packet that owns the dashboard request + auto-answer path.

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
    "Record a structured question for the user when you genuinely cannot proceed without their input (a choice between options, a confirmation, or free-text information). This call returns immediately and the user has NOT answered yet — the result only confirms the question was recorded, with answer null. Ask the same question in your reply text and wait for the user's next message; never treat this result as their answer.",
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
        description: "Read-only display chips (at most 8) shown on the question card; the user answers by replying in chat, not by tapping an option. Omit for a free-text question.",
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
