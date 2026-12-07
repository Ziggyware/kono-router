export interface GenerationMetrics {
  retrievalHits: number;
  adversarialCoverage: number;
  verificationScore: number;
  previewScore: number;
}

export function overallGenerationScore(
  metrics: GenerationMetrics,
): number {
  return (
    metrics.retrievalHits * 2 +
    metrics.adversarialCoverage * 3 +
    metrics.verificationScore * 4 +
    metrics.previewScore
  );
}
