export interface GenerationConstraints {
  language: string;
  strictTyping: boolean;
  preserveBehavior: boolean;
  dependenciesAllowed: boolean;
  performanceCritical: boolean;
  concurrencyCritical: boolean;
}

export const DEFAULT_CONSTRAINTS: GenerationConstraints = {
  language: "typescript",
  strictTyping: true,
  preserveBehavior: true,
  dependenciesAllowed: false,
  performanceCritical: false,
  concurrencyCritical: false,
};
