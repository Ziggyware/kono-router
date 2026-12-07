import type { IntentGraph } from './intent-graph.ts';
import type { RepositoryFile } from './repository-search.ts';
import { buildIntelligenceContext } from './repository-intelligence.ts';

export interface CodeGenerationEnvelope {
  intent: IntentGraph;
  retrievedFiles: string[];
  requiredTests: string[];
}

export function buildCodeGenerationEnvelope(
  intent: IntentGraph,
  repositoryFiles: RepositoryFile[],
): CodeGenerationEnvelope {
  const intelligence = buildIntelligenceContext(intent, repositoryFiles);

  return {
    intent,
    retrievedFiles: intelligence.context.files,
    requiredTests: intelligence.plan.testsRequired,
  };
}
