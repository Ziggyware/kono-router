export interface RepositoryContext {
  files: string[];
  exports: string[];
  tests: string[];
  invariants: string[];
}

export function emptyRepositoryContext(): RepositoryContext {
  return {
    files: [],
    exports: [],
    tests: [],
    invariants: [],
  };
}
