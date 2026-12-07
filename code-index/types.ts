/** Shared data model for the Kono code index + local agentic embeddings engine. */

export type SymbolKind =
  | "function" | "arrow" | "method" | "class" | "interface" | "type" | "enum"
  | "const" | "let" | "route" | "effect";

export type FileRole =
  | "entry" | "state" | "util" | "route" | "engine" | "tool-plane" | "toolbox"
  | "compiler" | "host" | "ui" | "test" | "index-tool" | "artifact";

export interface SourceSpan {
  startLine: number; // 1-based, first code line
  endLine: number;   // 1-based, inclusive
  startByte: number; // UTF-8 byte offset of first code char
  endByte: number;   // UTF-8 byte offset just past last code char
}

export interface SymbolRecord extends SourceSpan {
  id: string;            // `${file}#${name}` (+ `#2` on collision)
  name: string;          // function, Class.method, obj.prop, or "POST /v1/..."
  kind: SymbolKind;
  file: string;
  scope: "module" | "classic-global" | "member" | "nested";
  exported: boolean;
  async: boolean;
  generator: boolean;
  bytes: number;
  signature: string;     // single-line, truncated to 180 chars
  doc: string;           // cleaned leading JSDoc / line comments (max ~600 chars)
  section: string;       // nearest `// ---- N. title` / `// ====` banner above
  nestedFunctions: number;
  callees: string[];     // raw called names before resolution
  calls: string[];       // resolved symbol ids
  callers: string[];     // resolved reverse edges (filled by graph pass)
  captures: string[];    // non-local identifiers read/written (names)
  captureRefs: Array<{ name: string; target: string }>; // target = symbol id or `global:Name`
  routes: string[];      // HTTP routes registered or matched inside ("POST /v1/chat/completions")
  tools: string[];       // tool names referenced ("fs_write", ...)
  tests: string[];       // test names when file is a test suite
  features: string[];    // feature ids, strongest first
}

export interface ImportEdge {
  from: string;          // resolved repo-relative path when local, else specifier
  names: string[];       // imported local names (`ns.*` for namespace imports)
  typeOnly: boolean;
  sideEffect: boolean;
}

export interface FileRecord {
  path: string;
  bytes: number;
  lines: number;
  hash: string;          // sha-256 hex of contents
  role: FileRole;
  scope: "esm" | "classic-script";
  loadOrder: number | null; // index.html <script> position for classic UI scripts
  summary: string;       // 1–2 sentence purpose from file header
  sections: Array<{ line: number; title: string }>;
  imports: ImportEdge[];
  unusedImports: string[];     // imported local names never referenced outside import statements
  exports: string[];
  reExports: Array<{ from: string; names: string[] }>;
  importedBy: string[];
  providesGlobals: string[];
  consumesGlobals: Array<{ name: string; from: string }>;
  evalOrderDeps: string[];   // classic scripts that MUST evaluate before this file
  evalOrderHazards: string[]; // top-level reads of classic globals declared in later scripts
  symbols: string[];         // symbol ids in source order
  functions: string[];       // callable symbol ids only
  features: string[];
  generated: boolean;
}

export interface TestCaseRecord {
  name: string;
  file: string;
  line: number;
  symbolId: string;
  features: string[];
}

export interface FeatureFileRef {
  path: string;
  role: string;          // why this file belongs to the feature
  weight: number;
}

export interface FeatureRecord {
  id: string;
  title: string;
  summary: string;
  entryPoints: string[]; // HTTP routes, global hooks, CLI tasks
  files: FeatureFileRef[];
  symbols: string[];     // ranked callable/type symbol ids
  routes: string[];
  tests: string[];       // test case ids `${file} :: ${name}`
  related: string[];     // related feature ids via call graph
}

export interface RouteRecord {
  method: string;
  path: string;
  key: string;           // `${method} ${path}`
  file: string;
  line: number;
  symbolId: string;
  openapi: boolean;
  feature: string;
}

export interface RepoStats {
  files: number;
  sourceFiles: number;   // excluding generated artifacts
  bytes: number;
  lines: number;
  symbols: number;
  callables: number;
  features: number;
  routes: number;
  tests: number;
  over4096: number;
  over16384: number;
  over80000: number;
}

export interface CodeIndexData {
  version: 1;
  commit: string;
  builtAt: string;
  fingerprint: string;   // dual-lane 64-bit FNV-style digest over source hashes, index rules and derived inputs
  root: string;
  stats: RepoStats;
  files: Record<string, FileRecord>;
  symbols: Record<string, SymbolRecord>;
  features: Record<string, FeatureRecord>;
  routes: RouteRecord[];
  testCases: TestCaseRecord[];
  uiLoadOrder: string[];
  cycles: string[][];
  splitHistory: Array<{ from: string; into: string[]; note: string }>;
}

export interface EmbeddingMeta {
  dim: number;
  scale: number;
  docs: string[];        // doc ids: `sym:<id>`, `file:<path>`, `feat:<id>`, `test:<file> :: <name>`
  df: Record<string, number>;
  docLengths: number[];
  avgDocLength: number;
  totalDocs: number;
}

export interface QueryHit {
  id: string;
  kind: "symbol" | "file" | "feature" | "test";
  title: string;
  file: string;
  startLine: number;
  endLine: number;
  bytes: number;
  score: number;
  cosine: number;
  bm25: number;
  features: string[];
  why: string;
  source?: string;
}
