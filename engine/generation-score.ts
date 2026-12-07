import type { VerificationReport } from './principal-review.ts';

export function generationScore(report: VerificationReport): number {
  let score = 100;

  for (const finding of report.findings) {
    switch (finding.severity) {
      case 'critical': score -= 50; break;
      case 'high': score -= 20; break;
      case 'medium': score -= 10; break;
      case 'low': score -= 2; break;
    }
  }

  return Math.max(0, score);
}
