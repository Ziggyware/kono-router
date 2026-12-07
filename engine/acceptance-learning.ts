export interface GenerationOutcome {
  promptHash: string;
  modelId: string;
  accepted: boolean;
  editDistance: number;
  compilePassed: boolean;
  testsPassed: boolean;
}

export function calculateReward(outcome: GenerationOutcome): number {
  let reward = 0;
  if (outcome.accepted) reward += 100;
  if (outcome.compilePassed) reward += 25;
  if (outcome.testsPassed) reward += 50;
  reward -= outcome.editDistance;
  return reward;
}
