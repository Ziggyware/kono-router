export type AdversarialCase = 'empty' | 'null' | 'duplicate' | 'reordered' | 'malformed' | 'max' | 'timeout';

export interface GeneratedTestCase {
  name: string;
  caseType: AdversarialCase;
}

export function generateAdversarialCases(): GeneratedTestCase[] {
  return [
    { name: 'empty input', caseType: 'empty' },
    { name: 'null input', caseType: 'null' },
    { name: 'duplicate values', caseType: 'duplicate' },
    { name: 'reordered values', caseType: 'reordered' },
    { name: 'malformed payload', caseType: 'malformed' },
    { name: 'maximum payload', caseType: 'max' },
    { name: 'timeout behavior', caseType: 'timeout' },
  ];
}
