import type { IntentGraph } from './intent-graph.ts';
import type { RepositoryContext } from './context.ts';
import type { ChangePlan } from './change-plan.ts';
import type { VerificationReport } from './principal-review.ts';

export interface GeneratedArtifact {
  code: string;
  confidence: number;
}

export interface GenerationContext {
  intent: IntentGraph;
  repository: RepositoryContext;
  plan: ChangePlan;
}

export interface CodeGenerator {
  generate(context: GenerationContext, signal: AbortSignal): Promise<GeneratedArtifact>;
}

export interface Verifier {
  verify(artifact: GeneratedArtifact, signal: AbortSignal): Promise<VerificationReport>;
}
