export type FailureClass =
  | "NULL"
  | "TIMEOUT"
  | "BOUNDARY"
  | "RACE"
  | "OVERFLOW"
  | "LEAK"
  | "INJECTION"
  | "EXHAUSTIVENESS";

export interface FailurePrediction {
  class: FailureClass;
  severity: number;
  evidence: string;
}
