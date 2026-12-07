export interface ChangePlan {
  filesToModify: string[];
  filesToRead: string[];
  invariants: string[];
  testsRequired: string[];
  risks: string[];
}

export function createChangePlan(): ChangePlan {
  return {
    filesToModify: [],
    filesToRead: [],
    invariants: [],
    testsRequired: [],
    risks: [],
  };
}
