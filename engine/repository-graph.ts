export interface SymbolNode {
  id: string;
  name: string;
  kind: 'function' | 'class' | 'type' | 'interface' | 'route';
  file: string;
}

export interface DependencyEdge {
  from: string;
  to: string;
}

export interface RepositoryGraph {
  symbols: SymbolNode[];
  edges: DependencyEdge[];
}

export function createRepositoryGraph(): RepositoryGraph {
  return { symbols: [], edges: [] };
}
