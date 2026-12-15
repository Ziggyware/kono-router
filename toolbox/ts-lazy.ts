// Lazy TypeScript compiler loader. `import ts from "typescript"` at
// module top level cost ~49 MB RSS / ~21 MB heap in EVERY process
// (measured Dec 15) because toolbox/index pulls the AST tools into
// the boot graph — on a 512 MB host that is a tenth of total memory
// for a compiler most chat turns never touch. Load on first AST /
// semantic tool call instead; the module then stays resident (V8
// cannot unload it), but idle/chat-only processes never pay.
import type tsTypes from "typescript";

export type TS = typeof tsTypes;

let loaded: TS | null = null;
let loading: Promise<TS> | null = null;

export function loadTs(): Promise<TS> {
  if (loaded) return Promise.resolve(loaded);
  loading ??= import("typescript").then((m) => {
    loaded = ((m as { default?: TS }).default ?? m) as TS;
    return loaded;
  });
  return loading;
}

/** Synchronous access after loadTs() has resolved (AST walkers). */
export function tsSync(): TS {
  if (!loaded) throw new Error("typescript not loaded yet; await loadTs() first");
  return loaded;
}

export function tsLoaded(): boolean {
  return loaded !== null;
}
