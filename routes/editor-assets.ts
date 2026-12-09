// Serve the existing pinned compiler package, not a second generated/vendor copy.
// Only fixed public assets are exposed (never a user-supplied package path).
import type ts from "typescript";
const version: typeof ts.version = "5.9.3";
export const EDITOR_COMPILER_ASSET = `editor-typescript-${version}.js`;
export const EDITOR_LIBRARY_ASSET = `editor-lib.es5-${version}.d.ts`;
export const EDITOR_BROWSER_LIBRARY_ASSET = `editor-lib.browser-${version}.d.ts`;
export const EDITOR_DOM_LIBRARY_ASSET = `editor-lib.dom-${version}.d.ts`;
let browserLibrary: Promise<string> | undefined;
async function browserDeclarations(url: URL): Promise<string> {
  const visited = new Set<string>(), chunks: string[] = [];
  const load = async (name: string): Promise<void> => {
    if (visited.has(name)) return;
    if (!/^[a-z0-9.]+$/.test(name)) throw new Error("Invalid bundled library reference");
    visited.add(name);
    const content = await Deno.readTextFile(new URL(`lib.${name}.d.ts`, url));
    for (const match of content.matchAll(/<reference\s+lib=["']([a-z0-9.]+)["']\s*\/>/gi)) await load(match[1].toLowerCase());
    chunks.push(content);
  };
  await load("es2022.full");
  return chunks.join("\n");
}
export async function editorCompilerAsset(kind: "compiler" | "library" | "dom" | "browser" = "compiler"): Promise<Response> {
  try {
    const url = new URL(import.meta.resolve("typescript"));
    if (url.protocol !== "file:") throw new Error("Compiler package is not local");
    if (kind === "browser") {
      browserLibrary ??= browserDeclarations(url);
      try {
        return new Response(await browserLibrary, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
      } catch (error) { browserLibrary = undefined; throw error; }
    }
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
