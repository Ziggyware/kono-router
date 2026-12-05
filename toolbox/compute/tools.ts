/** Compute toolbox — one module per built-in tool specification. */
import type { ToolboxApi } from "../index.ts";
import type { ToolSpec } from "../types.ts";
import { calculateTool } from "./calculate.ts";
import { dataTool } from "./data.ts";
import { textTool } from "./text.ts";
import { timeTool } from "./time-tool.ts";
import { cryptoTool } from "./crypto-tool.ts";

export function computeTools(api: ToolboxApi): ToolSpec[] {
  return [
    calculateTool(),
    dataTool(api),
    textTool(),
    timeTool(),
    cryptoTool(),
  ];
}
