/**
 * checkin — one-command snapshot-push preparation (Packet G).
 *
 *   deno task checkin                       manifest for THIS worktree vs origin/main
 *   deno task checkin --json                machine-readable report on stdout
 *   deno task checkin --branch finish-a --branch finish-b
 *                                           union of packet branches + overlap pre-flight
 *   deno task checkin --worktree ../nokey-finish-a --worktree ../nokey-finish-b
 *
 * What it does, in one pass, so a push attempt is never wasted:
 *   1. Builds the changed/added file list from `git diff` vs --base
 *      (default origin/main) — tracked changes plus untracked, non-ignored
 *      files for worktrees; tree diff for branches. Deletions and renames
 *      are flagged explicitly: snapshot push cannot delete, so they block
 *      unless --allow-deletions acknowledges them.
 *   2. Validates EVERYTHING before push and reports all problems at once:
 *      path exists, UTF-8 decodable, no NUL/binary, no .github/workflows/*
 *      (the connector cannot push them), no .code-index/* (gitignored
 *      cache), per-file / total / count size caps.
 *   3. Emits the NUL-separated manifest (default ./checkin-manifest.bin)
 *      and the expected git blob SHA-1 list (default ./checkin-verify.json)
 *      so post-push verification compares remote blob hashes for changed
 *      files only instead of a full tree diff.
 *   4. Reports payload size + estimated push cost (~70s fixed + ~1s/file,
 *      measured 2026-12-13) BEFORE the push, and batches every source
 *      into ONE manifest: one push, one approval tap.
 *   5. With multiple sources, pre-flights integration overlaps: a file
 *      changed on 2+ sources with different content is a conflict,
 *      reported per file with its source list before any merge starts.
 *
 * Exit codes: 0 = manifest ready; 1 = validation/conflict problems (all
 * listed); 2 = usage/git error. Nothing is pushed by this script.
 */
import { join } from "node:path";

export interface CheckinOptions {
  base: string;
  branches: string[];
  worktrees: string[];
  allowDeletions: boolean;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
  manifestOut: string;
  verifyOut: string;
  json: boolean;
  cwd: string;
}

export interface ChangedFile {
  path: string;
  status: string; // A | M | D | R | ? (untracked)
  sources: string[];
  bytes: number;
  blobSha: string | null;
}

export interface CheckinReport {
  ok: boolean;
  base: string;
  sources: string[];
  files: ChangedFile[];
  deletions: Array<{ path: string; sources: string[] }>;
  conflicts: Array<{ path: string; variants: Array<{ source: string; blobSha: string }> }>;
  problems: string[];
  warnings: string[];
  totals: { fileCount: number; totalBytes: number; estimatedPushSeconds: number };
  manifestPath: string | null;
  verifyPath: string | null;
}

const DEFAULTS = {
  base: "origin/main",
  // Snapshot cap is 16 MiB; per-file cap sits above the largest legit
  // committed file (services.json ~340 KB, index shards < 1 MB) with room.
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxFiles: 500,
};

export function parseCheckinArgs(argv: string[], cwd: string): CheckinOptions {
  const opts: CheckinOptions = {
    base: DEFAULTS.base,
    branches: [],
    worktrees: [],
    allowDeletions: false,
    maxFileBytes: DEFAULTS.maxFileBytes,
    maxTotalBytes: DEFAULTS.maxTotalBytes,
    maxFiles: DEFAULTS.maxFiles,
    manifestOut: join(cwd, "checkin-manifest.bin"),
    verifyOut: join(cwd, "checkin-verify.json"),
    json: false,
    cwd,
  };
  const num = (flag: string, raw: string | undefined): number => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} needs a positive number, got ${raw}`);
    return Math.floor(n);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--allow-deletions") opts.allowDeletions = true;
    else if (a === "--base") opts.base = argv[++i] ?? opts.base;
    else if (a === "--branch") opts.branches.push(argv[++i] ?? "");
    else if (a === "--worktree") opts.worktrees.push(argv[++i] ?? "");
    else if (a === "--max-file-bytes") opts.maxFileBytes = num(a, argv[++i]);
    else if (a === "--max-total-bytes") opts.maxTotalBytes = num(a, argv[++i]);
    else if (a === "--max-files") opts.maxFiles = num(a, argv[++i]);
    else if (a === "--manifest-out") opts.manifestOut = argv[++i] ?? opts.manifestOut;
    else if (a === "--verify-out") opts.verifyOut = argv[++i] ?? opts.verifyOut;
    else if (a === "--help" || a === "-h") throw new Error("help");
    else throw new Error(`unknown flag: ${a} (try --help)`);
  }
  if (opts.branches.some((b) => !b) || opts.worktrees.some((w) => !w)) {
    throw new Error("--branch/--worktree need a value");
  }
  return opts;
}

async function git(cwd: string, args: string[]): Promise<Uint8Array> {
  const out = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr).trim().slice(0, 400)}`);
  }
  return out.stdout;
}

const dec = new TextDecoder();
const nulSplit = (bytes: Uint8Array): string[] =>
  dec.decode(bytes).split("\0").filter((s) => s.length > 0);

interface SourceChange {
  path: string;
  status: string;
  /** Read the file content as it would be pushed (worktree disk / branch blob). */
  read: () => Promise<Uint8Array | null>;
}

/** Parse `git diff --name-status -z` output (R/C carry two paths). */
export function parseNameStatusZ(bytes: Uint8Array): Array<{ status: string; path: string; from?: string }> {
  const parts = nulSplit(bytes);
  const out: Array<{ status: string; path: string; from?: string }> = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (/^[RC]/.test(status)) {
      const from = parts[i++];
      const path = parts[i++];
      out.push({ status: status[0], path, from });
    } else {
      out.push({ status: status[0], path: parts[i++] });
    }
  }
  return out;
}

async function worktreeChanges(dir: string, base: string, excludeAbs: Set<string>): Promise<SourceChange[]> {
  const diff = parseNameStatusZ(await git(dir, ["diff", "--name-status", "-z", base, "--"]));
  // The manifest/verify outputs are untracked by construction; never let
  // checkin include its own outputs in the manifest.
  const untracked = nulSplit(await git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .filter((p) => !excludeAbs.has(join(dir, p)));
  const changes: SourceChange[] = diff.map((d) => ({
    path: d.path,
    status: d.status,
    read: async () => {
      try { return await Deno.readFile(join(dir, d.path)); } catch { return null; }
    },
  }));
  for (const d of diff) {
    if (d.from) changes.push({ path: d.from, status: "D", read: () => Promise.resolve(null) });
  }
  for (const path of untracked) {
    changes.push({
      path,
      status: "?",
      read: async () => {
        try { return await Deno.readFile(join(dir, path)); } catch { return null; }
      },
    });
  }
  return changes;
}

async function branchChanges(cwd: string, base: string, branch: string): Promise<SourceChange[]> {
  const diff = parseNameStatusZ(await git(cwd, ["diff", "--name-status", "-z", base, branch, "--"]));
  const changes: SourceChange[] = diff.map((d) => ({
    path: d.path,
    status: d.status,
    read: async () => {
      try { return await git(cwd, ["show", `${branch}:${d.path}`]); } catch { return null; }
    },
  }));
  for (const d of diff) {
    if (d.from) changes.push({ path: d.from, status: "D", read: () => Promise.resolve(null) });
  }
  return changes;
}

/** Git blob SHA-1: sha1("blob <len>\0" + bytes) — matches `git hash-object`. */
export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const buf = new Uint8Array(header.length + bytes.length);
  buf.set(header);
  buf.set(bytes, header.length);
  const digest = await crypto.subtle.digest("SHA-1", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function runCheckin(opts: CheckinOptions): Promise<CheckinReport> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const sources: Array<{ label: string; changes: SourceChange[] }> = [];

  const excludeAbs = new Set([opts.manifestOut, opts.verifyOut]);
  if (!opts.branches.length && !opts.worktrees.length) {
    sources.push({ label: `worktree:${opts.cwd}`, changes: await worktreeChanges(opts.cwd, opts.base, excludeAbs) });
  }
  for (const dir of opts.worktrees) {
    sources.push({ label: `worktree:${dir}`, changes: await worktreeChanges(dir, opts.base, excludeAbs) });
  }
  for (const branch of opts.branches) {
    sources.push({ label: `branch:${branch}`, changes: await branchChanges(opts.cwd, opts.base, branch) });
  }

  // Union by path; track per-source content identity for overlap conflicts.
  interface Entry {
    path: string;
    statuses: Set<string>;
    sources: Set<string>;
    variants: Map<string, { source: string; bytes: Uint8Array; blobSha: string }>;
    deletedIn: Set<string>;
  }
  const entries = new Map<string, Entry>();
  const entryFor = (path: string): Entry => {
    let e = entries.get(path);
    if (!e) {
      e = { path, statuses: new Set(), sources: new Set(), variants: new Map(), deletedIn: new Set() };
      entries.set(path, e);
    }
    return e;
  };

  for (const { label, changes } of sources) {
    for (const change of changes) {
      const e = entryFor(change.path);
      e.sources.add(label);
      e.statuses.add(change.status);
      if (change.status === "D") {
        e.deletedIn.add(label);
        continue;
      }
      const bytes = await change.read();
      if (bytes === null) {
        problems.push(`${change.path} (${label}): listed by git diff but content is unreadable/missing`);
        continue;
      }
      const blobSha = await gitBlobSha(bytes);
      if (!e.variants.has(blobSha)) e.variants.set(blobSha, { source: label, bytes, blobSha });
    }
  }

  const files: ChangedFile[] = [];
  const deletions: CheckinReport["deletions"] = [];
  const conflicts: CheckinReport["conflicts"] = [];
  let totalBytes = 0;

  for (const e of [...entries.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const isDeletion = e.deletedIn.size > 0 && e.variants.size === 0;
    if (e.deletedIn.size > 0 && e.variants.size > 0) {
      conflicts.push({
        path: e.path,
        variants: [...e.variants.values()].map((v) => ({ source: v.source, blobSha: v.blobSha })),
      });
      problems.push(`${e.path}: deleted in ${[...e.deletedIn].join(", ")} but modified in another source — resolve before merge`);
      continue;
    }
    if (isDeletion) {
      deletions.push({ path: e.path, sources: [...e.deletedIn] });
      continue;
    }
    if (e.variants.size > 1) {
      conflicts.push({
        path: e.path,
        variants: [...e.variants.values()].map((v) => ({ source: v.source, blobSha: v.blobSha })),
      });
      problems.push(
        `${e.path}: changed with different content in ${[...e.variants.values()].map((v) => v.source).join(", ")} — merge/resolve first, then re-run checkin on the integrated tree`,
      );
      continue;
    }
    const variant = [...e.variants.values()][0];
    if (!variant) continue; // unreadable already reported
    const { bytes, blobSha } = variant;
    totalBytes += bytes.length;
    files.push({
      path: e.path,
      status: e.statuses.has("?") ? "?" : e.statuses.has("A") ? "A" : "M",
      sources: [...e.sources].sort(),
      bytes: bytes.length,
      blobSha,
    });

    // --- pre-flight validation: collect every problem, never stop early ---
    if (e.path.startsWith(".github/workflows/")) {
      problems.push(`${e.path}: workflow files cannot be pushed via the connector — push this file another way`);
    }
    if (e.path === ".code-index" || e.path.startsWith(".code-index/")) {
      problems.push(`${e.path}: .code-index/ is the gitignored local cache and must never be pushed`);
    }
    if (bytes.includes(0)) {
      problems.push(`${e.path}: contains NUL bytes (binary) — snapshot push is text-only`);
    } else {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        problems.push(`${e.path}: not valid UTF-8 — snapshot push would corrupt it`);
      }
    }
    if (bytes.length > opts.maxFileBytes) {
      problems.push(`${e.path}: ${bytes.length} bytes exceeds per-file cap ${opts.maxFileBytes} (--max-file-bytes)`);
    }
    if (e.sources.size > 1) {
      warnings.push(`${e.path}: changed identically in ${[...e.sources].sort().join(", ")} — deduplicated`);
    }
  }

  if (deletions.length && !opts.allowDeletions) {
    problems.push(
      `${deletions.length} deletion(s) cannot be applied by snapshot push: ${deletions.map((d) => d.path).join(", ")} — delete via another route, or re-run with --allow-deletions to acknowledge they stay on the remote`,
    );
  } else if (deletions.length) {
    warnings.push(`deletions acknowledged (--allow-deletions); they will NOT be removed by this push: ${deletions.map((d) => d.path).join(", ")}`);
  }
  if (files.length > opts.maxFiles) {
    problems.push(`${files.length} files exceeds count cap ${opts.maxFiles} (--max-files)`);
  }
  if (totalBytes > opts.maxTotalBytes) {
    problems.push(`payload ${totalBytes} bytes exceeds total cap ${opts.maxTotalBytes} (--max-total-bytes)`);
  }
  if (!files.length && !problems.length) warnings.push("no changed files vs base — nothing to push");
  // 60-second rule: payload is our only lever on push time (connector
  // variance is not). Over 1 MiB, name the largest files so the cause
  // is visible before the push, not after a slow one.
  if (totalBytes > 1024 * 1024) {
    const largest = [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 5);
    warnings.push(
      `payload ${(totalBytes / 1048576).toFixed(2)} MiB exceeds the 1 MiB budget — largest: ${largest.map((f) => `${f.path} (${(f.bytes / 1024).toFixed(0)} KiB)`).join(", ")}`,
    );
  }

  const ok = problems.length === 0;
  let manifestPath: string | null = null;
  let verifyPath: string | null = null;
  if (ok && files.length) {
    // NUL-delimited and NUL-terminated: push-files rejects a manifest
    // without the trailing NUL (verified against the real CLI 2026-12-13).
    await Deno.writeFile(opts.manifestOut, new TextEncoder().encode(files.map((f) => f.path).join("\0") + "\0"));
    manifestPath = opts.manifestOut;
    await Deno.writeTextFile(opts.verifyOut, JSON.stringify({
      base: opts.base,
      generatedAt: new Date().toISOString(),
      files: files.map((f) => ({ path: f.path, blobSha: f.blobSha, bytes: f.bytes })),
    }, null, 2) + "\n");
    verifyPath = opts.verifyOut;
  }

  return {
    ok,
    base: opts.base,
    sources: sources.map((s) => s.label),
    files,
    deletions,
    conflicts,
    problems,
    warnings,
    totals: {
      fileCount: files.length,
      totalBytes,
      // Measured 2026-12-13: ~70s fixed + ~1s/file connector overhead.
      estimatedPushSeconds: files.length ? 70 + files.length : 0,
    },
    manifestPath,
    verifyPath,
  };
}

export function renderSummary(r: CheckinReport): string {
  const kb = (b: number) => b >= 1024 * 1024 ? `${(b / 1048576).toFixed(2)} MiB` : `${(b / 1024).toFixed(1)} KiB`;
  const lines: string[] = [];
  lines.push(`checkin vs ${r.base} — ${r.sources.length} source(s) batched into ONE manifest (one push, one approval):`);
  for (const s of r.sources) lines.push(`  ${s}`);
  lines.push(`payload: ${r.totals.fileCount} files, ${kb(r.totals.totalBytes)} (${r.totals.totalBytes} B), estimated push ~${r.totals.estimatedPushSeconds}s`);
  const largest = [...r.files].sort((a, b) => b.bytes - a.bytes).slice(0, 5);
  if (largest.length) lines.push(`largest: ${largest.map((f) => `${f.path} (${kb(f.bytes)})`).join(", ")}`);
  if (r.deletions.length) lines.push(`deletions (snapshot push cannot delete): ${r.deletions.map((d) => d.path).join(", ")}`);
  if (r.conflicts.length) {
    lines.push(`OVERLAPS (${r.conflicts.length}) — same file, different content across sources:`);
    for (const c of r.conflicts) lines.push(`  ${c.path}: ${c.variants.map((v) => `${v.source}@${v.blobSha.slice(0, 8)}`).join(" vs ")}`);
  }
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  if (r.problems.length) {
    lines.push(`PROBLEMS (${r.problems.length}) — fix all of these, then re-run; no push attempted:`);
    for (const p of r.problems) lines.push(`  - ${p}`);
  } else if (r.manifestPath) {
    lines.push(`manifest: ${r.manifestPath}`);
    lines.push(`verify list (expected blob SHAs): ${r.verifyPath}`);
    lines.push(`ready: push the manifest, then compare remote blob hashes against the verify list (changed files only).`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  try {
    const opts = parseCheckinArgs(Deno.args, Deno.cwd());
    const report = await runCheckin(opts);
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else console.log(renderSummary(report));
    if (!report.ok) Deno.exit(1);
  } catch (e) {
    if ((e as Error).message === "help") {
      console.log("Usage: deno task checkin [--base origin/main] [--branch B ...] [--worktree DIR ...]\n" +
        "  [--json] [--allow-deletions] [--max-file-bytes N] [--max-total-bytes N] [--max-files N]\n" +
        "  [--manifest-out PATH] [--verify-out PATH]\n" +
        "Default: this worktree vs origin/main, one manifest, full pre-flight validation.");
      Deno.exit(0);
    }
    console.error(`checkin: ${(e as Error).message}`);
    Deno.exit(2);
  }
}
