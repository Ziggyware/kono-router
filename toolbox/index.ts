// The toolbox: one registry, built by composition. Each module is independent
// (types in, ToolSpec out), so adding a capability never means touching the
// kernel or the other tools.

import type { ToolSpec } from "./types.ts";
import { webTools } from "./web.ts";
import { evaluationTools } from "./evaluation.ts";
import { peerTools } from "./peers.ts";
import { skillTools } from "./skills.ts";
import { fileTools } from "./files.ts";
import { semanticTools } from "./workspace-semantic.ts";
import { projectTools } from "./project.ts";
import { testingTools } from "./testing.ts";
import { teamTools } from "./team.ts";
import { durableWorkflowTools } from "./durable-workflow.ts";
import { workflowTools } from "./workflow.ts";
import { memoryTools } from "./memory.ts";
import { ragTools } from "./rag.ts";
import { ragQueryTools } from "./rag-query-tools.ts";
import { contextRagTools } from "./context-rag.ts";
import { embedTools } from "./vector.ts";
import { embedIntegrationTools } from "./embed-integrations.ts";
import { embedUseTools } from "./embed-uses.ts";
import { embedCodeUseTools } from "./embed-code-uses.ts";
import { clipboardTools } from "./clipboard.ts";
import { taskTools } from "./task.ts";
import { codeIndexTools } from "./code_index.ts";
import { specialistTools } from "./specialist.ts";
import { computeTools as makeComputeTools } from "./compute.ts";
import { askUserTools } from "./ask-user.ts";
import { knowledgeTools } from "./knowledge.ts";

/** Kernel facilities a few tools need. Injected, never imported at runtime. */
export interface ToolboxApi {
  validateJson: (input: unknown, schema: unknown, options?: { coerce?: boolean }) => {
    ok: boolean;
    value: unknown;
    repaired?: boolean;
    repairs?: number;
    issues: Array<{ path: string; keyword: string; message: string; severity: string }>;
  };
}

export function toolboxTools(api: ToolboxApi): ToolSpec[] {
  return [
    ...webTools,
    ...evaluationTools,
    ...peerTools,
    ...skillTools,
    ...fileTools,
    ...semanticTools,
    ...projectTools,
    ...testingTools,
    ...teamTools,
    ...workflowTools,
    ...durableWorkflowTools,
    ...memoryTools,
    ...ragTools,
    ...ragQueryTools,
    ...contextRagTools,
    ...embedTools,
    ...embedIntegrationTools,
    ...embedUseTools,
    ...embedCodeUseTools,
    ...clipboardTools,
    ...taskTools,
    ...codeIndexTools,
    ...specialistTools,
    ...makeComputeTools(api),
    ...askUserTools,
    ...knowledgeTools,
  ];
}

export function registerToolbox(register: (spec: ToolSpec) => unknown, api: ToolboxApi): void {
  for (const spec of toolboxTools(api)) register(spec);
}

export type { ToolSpec };
