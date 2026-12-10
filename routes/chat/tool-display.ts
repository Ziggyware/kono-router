/** Bounded display copies only; never alter the model's actual tool messages. */
import type { ToolCallDelta } from "../../types.ts";
import type { ToolRoundOutcome } from "../chat-dispatch.ts";

export function toolRoundDisplay(outcome: ToolRoundOutcome, calls: Array<Pick<ToolCallDelta, "id" | "function">>, assistant = "") {
  let remaining = 16_000;
  return outcome.executed.map((entry, index) => {
    const message = outcome.messages.find((m) => m.tool_call_id === entry.id);
    const text = typeof message?.content === "string" ? message.content : undefined;
    const result = text?.slice(0, Math.min(4_000, remaining));
    remaining -= result?.length ?? 0;
    return {
      ...entry, tool: entry.name, status: entry.ok ? "completed" : "failed",
      arguments: calls.find((call) => call.id === entry.id)?.function?.arguments ?? "",
      ...(text !== undefined ? { result, result_truncated: result!.length < text.length } : {}),
      ...(index === 0 && assistant ? { assistant_content: assistant.slice(0, 8_000), assistant_truncated: assistant.length > 8_000 } : {}),
    };
  });
}
