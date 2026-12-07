import type { VerificationReport } from './principal-review.ts';

export function needsRepair(report: VerificationReport): boolean {
  return report.findings.some(f =>
    f.severity === 'critical' ||
    f.severity === 'high'
  );
}
