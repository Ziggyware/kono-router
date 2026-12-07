import type { RepositoryContext } from './context.ts';

export interface RepositoryFile {
  path: string;
  contents: string;
}

export function buildRepositoryContext(query: string, files: readonly RepositoryFile[]): RepositoryContext {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const ranked = files.map(file => ({
    path: file.path,
    score: tokens.reduce((n,t)=> n + (file.contents.toLowerCase().includes(t) ? 1 : 0), 0),
  })).filter(x => x.score > 0).sort((a,b)=>b.score-a.score).slice(0,20);

  return {
    files: ranked.map(x=>x.path),
    exports: [],
    tests: ranked.filter(x=>x.path.includes('test')).map(x=>x.path),
    invariants: [],
  };
}
