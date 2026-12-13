// Shared jsdom loader for the [ui] DOM tests.
//
// jsdom is a declared devDependency (package.json, pinned by deno.lock);
// `deno install` materializes it into node_modules, and that pinned copy
// is preferred so every [ui] test runs the same DOM implementation. The
// legacy /tmp/tools location is kept as a fallback for checkouts where
// dependencies were never installed. When neither resolves, loadJsdom()
// returns null and callers mark their [ui] tests ignored — they must not
// silently pass, so the ignore shows up in the test counts.
// deno-lint-ignore-file no-explicit-any
import { createRequire } from "node:module";

let cached: any | undefined;

export function loadJsdom(): any {
  if (cached !== undefined) return cached;
  try {
    cached = createRequire(import.meta.url)("jsdom");
  } catch {
    try {
      cached = createRequire("/tmp/tools/package.json")("jsdom");
    } catch {
      cached = null;
    }
  }
  return cached;
}
