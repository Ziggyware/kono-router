import { operationalNumber } from "../../engine/operational-settings.ts";
/** Bounded display copies only; never alter the model's actual tool messages. */
import type { ToolCallDelta } from "../../types.ts";
import type { ToolRoundOutcome } from "../chat-dispatch.ts";
import { toolCallView } from "../../tool-plane/call-parser.ts";

export function toolRoundDisplay(outcome: ToolRoundOutcome, calls: Array<Pick<ToolCallDelta, "id" | "function">>, assistant = "", thinking = "") {
  let remaining = operationalNumber("KONO_CHAT_TOOL_ROUND_CHARS");
  const perCall = operationalNumber("KONO_CHAT_TOOL_RESULT_CHARS");
  const interim = operationalNumber("KONO_CHAT_ASSISTANT_INTERIM_CHARS");
  const FILE_TOOLS = new Set(["fs_read", "read_file", "cat", "open_file", "file_read", "fs_write", "write_file", "save_file", "create_file", "fs_patch", "edit_file"]);
  return outcome.executed.map((entry, index) => {
    const message = outcome.messages.find((m) => m.tool_call_id === entry.id);
    const text = typeof message?.content === "string" ? message.content : undefined;
    // File content is never display-truncated (bounded only by the
    // 262144-char tool-result ceiling); generic results keep budgets.
    const fileTool = FILE_TOOLS.has(entry.name);
    const result = text?.slice(0, fileTool && perCall > 0 ? 262144 : Math.min(perCall, remaining));
    if (!fileTool) remaining -= result?.length ?? 0;
    return {
      ...entry, tool: entry.name, status: entry.ok ? "completed" : "failed",
      arguments: toolCallView(calls.find((call) => call.id === entry.id)).arguments,
      ...(text !== undefined ? { result, result_hidden: perCall === 0, result_truncated: result!.length < text.length } : {}),
      ...(index === 0 && assistant ? { assistant_content: assistant.slice(0, interim), assistant_truncated: assistant.length > interim } : {}),
      // The model's reasoning for this round rides the first call so the
      // client can persist and show it; bounded like the interim prose.
      ...(index === 0 && thinking ? { thinking: thinking.slice(0, interim), thinking_truncated: thinking.length > interim } : {}),
    };
  });
}
