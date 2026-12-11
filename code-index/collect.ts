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
  for (const e of entries) {
    if (e.name.startsWith(".") && e.name !== ".well-known") continue;
    const full = join(dir, e.name);
    if (e.isDirectory) {
      if (!SKIP_DIRS.has(e.name)) await walk(root, full, out);
    } else if (e.isFile && /\.(?:ts|js|mjs)$/.test(e.name) && !e.name.endsWith(".d.ts")) {
      out.push(relative(root, full).replace(/\\/g, "/"));
    }
  }
}

export async function collectRepo(root: string): Promise<{
  files: CollectedFile[];
  uiLoadOrder: string[];
  openapiRoutes: Set<string>;
  openapiHash: string;
  commit: string;
}> {
  const paths: string[] = [];
  await walk(root, root, paths);
  let uiLoadOrder: string[] = [];
  try { uiLoadOrder = parseUiLoadOrder(await Deno.readTextFile(join(root, "index.html"))); } catch { /* no shell */ }
  let openapiRoutes = new Set<string>();
  let openapiText = "";
  try {
    openapiText = (await Deno.readTextFile(join(root, "openapi.json"))).replace(/\r\n/g, "\n");
    openapiRoutes = parseOpenApiRoutes(openapiText);
  } catch { /* optional */ }
  const openapiHash = await sha256Hex(openapiText);

  const files: CollectedFile[] = [];
  for (const path of paths) {
    // Normalize line endings so byte counts, hashes and spans are identical
    // for LF (Linux) and CRLF (Windows) checkouts of the same tree.
    const text = (await Deno.readTextFile(join(root, path))).replace(/\r\n/g, "\n").replace(/\r(?!\n)/g, "\n");
    const generated = GENERATED_FILES.has(path);
    const classicIdx = uiLoadOrder.indexOf(path);
    files.push({
      path,
      text,
      bytes: new TextEncoder().encode(text).length,
      lines: text.split("\n").length,
      hash: await sha256Hex(text),
      role: roleFor(path, generated),
      scope: classicIdx >= 0 ? "classic-script" : "esm",
      loadOrder: classicIdx >= 0 ? classicIdx : null,
      generated,
    });
  }
  // Classic scripts first in load order inside ui/, everything else path-sorted; resolution uses loadOrder.
  let commit = "unknown";
  try {
    const proc = new Deno.Command("git", { args: ["rev-parse", "--short", "HEAD"], cwd: root, stdout: "piped", stderr: "null" }).outputSync();
    if (proc.success) commit = new TextDecoder().decode(proc.stdout).trim();
  } catch { /* git unavailable in stripped deploys */ }
  return { files, uiLoadOrder, openapiRoutes, openapiHash, commit };
}
