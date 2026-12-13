/** Discovers source files, index.html classic-script order, OpenAPI routes, and git commit. */
import { join, relative } from "node:path";
import type { FileRole } from "./types.ts";

const SKIP_DIRS = new Set([".git", "node_modules", ".code-index", "vendor", "_fresh", ".cache", "dist", "build"]);
const GENERATED_FILES = new Set(["main-split1.ts", "main-strings.ts"]);

export interface CollectedFile {
  path: string;
  text: string;
  bytes: number;
  lines: number;
  hash: string;
  role: FileRole;
  scope: "esm" | "classic-script";
  loadOrder: number | null;
  generated: boolean;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function roleFor(path: string, generated: boolean): FileRole {
  if (generated) return "artifact";
  if (path.startsWith("tests/") || path === "tests.ts" || /(?:_test|\.test)\.(?:ts|js|mjs)$/.test(path)) return "test";
  if (path.startsWith("code-index/")) return "index-tool";
  if (path.startsWith("routes/")) return "route";
  if (path.startsWith("engine/")) return "engine";
  if (path.startsWith("toolbox/")) return "toolbox";
  if (path.startsWith("tool-plane/") || path.startsWith("schema/") || /^tools(?:-[\w]+)?\.ts$/.test(path)) return "tool-plane";
  if (path.startsWith("compiler/")) return "compiler";
  if (path.startsWith("host/")) return "host";
  if (path.startsWith("ui/")) return "ui";
  if (path === "main.ts") return "entry";
  if (path === "state.ts" || path === "kv-store.ts") return "state";
  return "util";
}

export function parseUiLoadOrder(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc=["']\/?(ui\/[^"']+\.(?:js|mjs))["'][^>]*>/gi)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

export function parseOpenApiRoutes(specText: string): Set<string> {
  const keys = new Set<string>();
  try {
    const spec = JSON.parse(specText) as { paths?: Record<string, Record<string, unknown>> };
    for (const [p, methods] of Object.entries(spec.paths ?? {})) {
      for (const m of Object.keys(methods ?? {})) {
        if (/^(get|post|put|patch|delete|head|options)$/i.test(m)) keys.add(`${m.toUpperCase()} ${p}`);
      }
    }
  } catch { /* missing or invalid spec: route table simply marks everything undocumented */ }
  return keys;
}

async function walk(root: string, dir: string, out: string[]): Promise<void> {
  const entries: Deno.DirEntry[] = [];
  for await (const e of Deno.readDir(dir)) entries.push(e);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const subdirs: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".") && e.name !== ".well-known") continue;
    const full = join(dir, e.name);
    if (e.isDirectory) {
      if (!SKIP_DIRS.has(e.name)) subdirs.push(full);
    } else if (e.isFile && /\.(?:ts|js|mjs)$/.test(e.name) && !e.name.endsWith(".d.ts")) {
      out.push(relative(root, full).replace(/\\/g, "/"));
    }
  }
  // Directory reads are independent. Final path order is restored by the
  // caller, so parallel discovery cannot change index output.
  await Promise.all(subdirs.map((subdir) => walk(root, subdir, out)));
}

async function mapBounded<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index], index);
    }
  }));
  return out;
}

export async function collectRepo(root: string): Promise<{
  files: CollectedFile[];
  uiLoadOrder: string[];
  openapiRoutes: Set<string>;
  openapiHash: string;
  commit: string;
}> {
  const paths: string[] = [];
  const commitPromise = (async () => {
    try {
      const proc = await new Deno.Command("git", {
        args: ["rev-parse", "--short", "HEAD"],
        cwd: root,
        stdout: "piped",
        stderr: "null",
      }).output();
      return proc.success ? new TextDecoder().decode(proc.stdout).trim() : "unknown";
    } catch {
      return "unknown"; // git unavailable in stripped deploys
    }
  })();
  const [uiLoadOrder, openapiText] = await Promise.all([
    Deno.readTextFile(join(root, "index.html")).then(parseUiLoadOrder).catch(() => [] as string[]),
    Deno.readTextFile(join(root, "openapi.json"))
      .then((text) => text.replace(/\r\n/g, "\n"))
      .catch(() => ""),
    walk(root, root, paths),
  ]);
  paths.sort((a, b) => a.localeCompare(b));
  const openapiRoutes = parseOpenApiRoutes(openapiText);
  const openapiHash = await sha256Hex(openapiText);
  const classicIndex = new Map(uiLoadOrder.map((path, index) => [path, index]));
  const encoder = new TextEncoder();

  // Reading and hashing ~500 files sequentially dominated every cache
  // freshness check. Bounded parallelism preserves path order, hashes,
  // byte counts, and spans exactly while overlapping filesystem work.
  const files = await mapBounded(paths, 32, async (path): Promise<CollectedFile> => {
    // Normalize line endings so byte counts, hashes and spans are identical
    // for LF (Linux) and CRLF (Windows) checkouts of the same tree.
    const text = (await Deno.readTextFile(join(root, path))).replace(/\r\n/g, "\n").replace(/\r(?!\n)/g, "\n");
    const generated = GENERATED_FILES.has(path);
    const classicIdx = classicIndex.get(path) ?? -1;
    return {
      path,
      text,
      bytes: encoder.encode(text).length,
      lines: text.split("\n").length,
      hash: await sha256Hex(text),
      role: roleFor(path, generated),
      scope: classicIdx >= 0 ? "classic-script" : "esm",
      loadOrder: classicIdx >= 0 ? classicIdx : null,
      generated,
    };
  });
  return { files, uiLoadOrder, openapiRoutes, openapiHash, commit: await commitPromise };
}
