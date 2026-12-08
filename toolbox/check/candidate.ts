import type { Store } from "../store.ts";
import { allManifests, readAll, workspaceSig } from "../files/store.ts";
import { contentId, normalizePath } from "../util.ts";
import { checkProject } from "./project.ts";

/** Dry-run an existing file's replacement against its actual workspace. */
export async function checkCandidate(s: Store, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("candidate must be an object");
  const c = input as Record<string, unknown>;
  if (Object.keys(c).some((k) => !["path", "content", "expect_sha256"].includes(k)) || typeof c.path !== "string" || !c.path || c.path !== normalizePath(c.path) || typeof c.content !== "string" || c.content.length > 16000 || typeof c.expect_sha256 !== "string") throw new Error("invalid candidate path, content or hash");
  if (!/\.(?:[cm]?[jt]s|[jt]sx|css|html?|json)$/i.test(c.path)) throw new Error("unsupported candidate source type");
  const all = await allManifests(s), target = all.find((m) => m.path === c.path);
  if (!target || target.binary || target.sha !== c.expect_sha256) throw new Error("candidate file changed or is unavailable");
  if (all.some((m) => !m.binary && m.bytes > 512 * 1024) || all.reduce((n, m) => n + (m.binary ? 0 : m.bytes), 0) > 4 * 1024 * 1024) throw new Error("candidate validation needs a fully readable project under 4 MiB");
  const sig = await workspaceSig(s, all), files = new Map<string, string | null>();
  for (const m of all) {
    if (m.binary) { files.set(m.path, null); continue; }
    const bytes = await readAll(s, m);
    if (await contentId(bytes) !== m.sha) throw new Error("workspace changed during candidate validation");
    files.set(m.path, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  }
  files.set(c.path, c.content);
  const result = await checkProject(files, { semantic: true });
  if (await workspaceSig(s) !== sig) throw new Error("workspace changed during candidate validation");
  const errors = result.diagnostics.filter((d) => d.severity === "error").length;
  return { ...result, sig, errors, warnings: result.diagnostics.length - errors, diagnostics: result.diagnostics.slice(0, 200), truncated: result.diagnostics.length > 200, candidate: { path: c.path, sha: await contentId(c.content) } };
}
