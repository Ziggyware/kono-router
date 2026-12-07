import { buildIntentGraph } from './intent-graph.ts';
import type { IntentGraph } from './intent-graph.ts';

export interface CodegenRequestAnalysis {
  intent: IntentGraph;
  estimatedComplexity: number;
  requiresReasoning: boolean;
}

export function analyzeCodegenPrompt(prompt: string): CodegenRequestAnalysis {
  const intent = buildIntentGraph(prompt);

  const estimatedComplexity = Math.min(
    100,
    Math.max(1, Math.floor(prompt.length / 50)),
  );

  return {
    intent,
    estimatedComplexity,
    requiresReasoning:
      intent.securityCritical ||
      intent.concurrencyCritical ||
      estimatedComplexity > 20,
  };
}
