/** Workspace file store, hunks & diff — see toolbox/files/*.ts. */

// Public barrel for toolbox/files.ts — split along functional seams. Import surface is unchanged.
export { allManifests, applyHunks, lineDiff, manifest, readAll, workspaceSig } from "./files/store.ts";
export type { Manifest } from "./files/store.ts";
export { fileTools } from "./files/tools.ts";
