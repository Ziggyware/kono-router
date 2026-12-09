// Serve the existing pinned compiler package, not a second generated/vendor copy.
// Only fixed public assets are exposed (never a user-supplied package path).
import type ts from "typescript";
const version: typeof ts.version = "5.9.3";
export const EDITOR_COMPILER_ASSET = `editor-typescript-${version}.js`;
export const EDITOR_LIBRARY_ASSET = `editor-lib.es5-${version}.d.ts`;
export const EDITOR_DOM_LIBRARY_ASSET = `editor-lib.dom-${version}.d.ts`;
export async function editorCompilerAsset(kind: "compiler" | "library" | "dom" = "compiler"): Promise<Response> {
  try {
    const url = new URL(import.meta.resolve("typescript"));
    if (url.protocol !== "file:") throw new Error("Compiler package is not local");
    return new Response(await Deno.readFile(kind === "library" ? new URL("lib.es5.d.ts", url) : kind === "dom" ? new URL("lib.dom.d.ts", url) : url), {
      headers: {
        "Content-Type": kind !== "compiler" ? "text/plain; charset=utf-8" : "text/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response("Editor compiler unavailable", { status: 503 });
  }
}
