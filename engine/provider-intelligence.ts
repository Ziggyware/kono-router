import type { IntentGraph } from './intent-graph.ts';

export interface ProviderCandidate {
  providerId: string;
  reasoning: boolean;
  coding: boolean;
  vision: boolean;
  score: number;
}

export function scoreProviderForIntent(intent: IntentGraph, candidate: ProviderCandidate): number {
  let score = candidate.score;

  if (intent.performanceCritical) score += 5;
  if (intent.securityCritical && candidate.reasoning) score += 10;
  if (intent.taskType === 'implementation' && candidate.coding) score += 10;

  return score;
}

export function rankProviders(intent: IntentGraph, candidates: ProviderCandidate[]): ProviderCandidate[] {
  return [...candidates].sort((a,b)=>scoreProviderForIntent(intent,b)-scoreProviderForIntent(intent,a));
}
