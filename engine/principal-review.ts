export type RiskLevel = 'critical' | 'high' | 'medium' | 'low';

export interface VerificationFinding {
  severity: RiskLevel;
  category: string;
  evidence: string;
}

export interface VerificationReport {
  findings: VerificationFinding[];
}

export function createVerificationReport(): VerificationReport {
  return { findings: [] };
}
