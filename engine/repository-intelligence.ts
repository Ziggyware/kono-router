import type { IntentGraph } from './intent-graph.ts';
import type { RepositoryContext } from './context.ts';
import { buildRepositoryContext, type RepositoryFile } from './repository-search.ts';
import { generateAdversarialCases } from './adversarial-tests.ts';
import { evaluatePreview } from './preview-quality.ts';
import { createChangePlan, type ChangePlan } from './change-plan.ts';

export interface IntelligenceResult {
  intent: IntentGraph;
  context: RepositoryContext;
  plan: ChangePlan;
  adversarialCases: ReturnType<typeof generateAdversarialCases>;
}

export function buildIntelligenceContext(
  intent: IntentGraph,
  repositoryFiles: RepositoryFile[],
): IntelligenceResult {
  const context = buildRepositoryContext(
    intent.requirements.join(' '),
    repositoryFiles,
  );

  const plan = createChangePlan();
  plan.filesToRead.push(...context.files);
  plan.testsRequired.push(
    ...generateAdversarialCases().map(x => x.name),
  );

  return {
    intent,
    context,
    plan,
    adversarialCases: generateAdversarialCases(),
  };
}

export function scoreGeneratedPreview(html: string) {
  return evaluatePreview(html);
}
