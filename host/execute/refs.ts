/** Host plan execution & ref substitution — see host/execute/*.ts. */

import { REQUEST_POLICY } from "../../engine/request-policy.ts";
import type { Assembled, BuiltRequest, ChatMessage, Chunk, ChunkResult, Json } from "../contracts.ts";
import { errText, goalText, isRecord, safeStringify, tailCap } from "../support.ts";

export interface ExecuteOptions {
  chunkMs: number;
  synthMs: number;
}

export interface ExecuteOutcome {
  results: ChunkResult[];
  assembled: Assembled;
}

const DEP_OUTPUT_CHARS = 2_000;
export const RETRYABLE = /timeout|deadline|429|rate.?limit|ECONN|EAI_AGAIN|ENOTFOUND|fetch failed|network|socket|5\d\d/i;

const WHOLE_REF = /^\$\{?([a-z][a-z0-9_]{0,23})(?:[./]([^}]*))?\}?$/;
const INLINE_REF = /\$\{?([a-z][a-z0-9_]{0,23})(?:[./]([^}\s"',)]*))?\}?/g;

function pathGet(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  let cursor: unknown = value;
  for (const part of path.split(/[./]/)) {
    for (const segment of part.replace(/\[(\d+)\]/g, ".$1").split(".")) {
      if (!segment) continue;
      if (Array.isArray(cursor)) {
        const index = Number(segment);
        if (!Number.isInteger(index)) return undefined;
        cursor = cursor[index];
      } else if (isRecord(cursor)) {
        cursor = cursor[segment];
      } else {
        return undefined;
      }
    }
  }
  return cursor;
}

/** `$facts`, `$facts/items/0/title`, `${facts.count}` → the earlier chunk's
 *  value. Whole-string refs keep their type; inline refs become text. */
export function substituteRefs(
  value: unknown,
  results: ReadonlyMap<string, ChunkResult>,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const lookup = (id: string): ChunkResult => {
    const res = results.get(id);
    if (!res || res.status !== "ok") throw new Error(`REF_UNAVAILABLE: $${id}`);
    return res;
  };
  const visit = (v: unknown): unknown => {
    if (typeof v === "string") {
      const whole = v.match(WHOLE_REF);
      if (whole) {
        const res = lookup(whole[1]);
        return pathGet(res.value !== undefined ? res.value : res.output, whole[2]);
      }
      return v.replace(INLINE_REF, (_match, id: string, path?: string) => {
        const res = lookup(id);
        const got = pathGet(res.value !== undefined ? res.value : res.output, path);
        return typeof got === "string" ? got : safeStringify(got, 4_000);
      });
    }
    if (Array.isArray(v)) return v.map(visit);
    if (isRecord(v)) {
      const out: Json = {};
      for (const [key, item] of Object.entries(v)) out[key] = visit(item);
      return out;
    }
    return v;
  };
  try {
    return { ok: true, value: visit(value) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

export function createSemaphore(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = queue.shift();
      if (next) next();
    }
  };
}

export function chunkMessages(
  built: BuiltRequest,
  chunk: Chunk,
  deps: ChunkResult[],
  index: number,
  total: number,
): ChatMessage[] {
  const system =
    `You are running chunk ${index + 1} of ${total} of a routed request. ` +
    "Do only this chunk's job, as briefly as the job allows, and never restate the overall goal. " +
    "The host runs tools; you do not.";
  const earlier = deps
    .filter((d) => d.status === "ok")
    .map((d) => `## ${d.chunk.id} — ${d.chunk.title}\n${tailCap(d.output, DEP_OUTPUT_CHARS).text}`)
    .join("\n\n");
  const user = [
    `GOAL (context only, do not answer it):\n${tailCap(goalText(built.request.messages, 1_500), 1_500).text}`,
    earlier ? `EARLIER CHUNKS:\n${earlier}` : "",
    `YOUR CHUNK (${chunk.id} — ${chunk.title}):\n${chunk.prompt ?? chunk.title}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return [
    { role: "system", content: REQUEST_POLICY },
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/**
 * A plan whose answer chunks form a chain (draft → polish → final) has exactly
 * one terminal answer, and that answer already consumed everything before it.
 * Collapsing the chain to it is both the cheapest and the most faithful
 * assembly: no extra model call, no re-summarising, no lost nuance.
 */
export function terminalAnswer(ordered: ChunkResult[]): ChunkResult | undefined {
  const ok = ordered.filter((r) => r.status === "ok");
  const okIds = new Set(ok.map((r) => r.chunk.id));
  const consumed = new Set<string>();
  for (const r of ok) for (const dep of r.chunk.needs) consumed.add(dep);
  const terminals = ok.filter((r) => r.chunk.kind === "answer" && !consumed.has(r.chunk.id));
  if (terminals.length !== 1) return undefined;
  const terminal = terminals[0];
  const byId = new Map(ok.map((r) => [r.chunk.id, r]));
  const ancestors = new Set<string>();
  const stack = [...terminal.chunk.needs];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (ancestors.has(id) || !okIds.has(id)) continue;
    ancestors.add(id);
    const dep = byId.get(id);
    if (dep) stack.push(...dep.chunk.needs);
  }
  for (const r of ok) {
    if (r.chunk.id === terminal.chunk.id) continue;
    if (!ancestors.has(r.chunk.id)) return undefined;
  }
  return terminal;
}

export function degradationText(results: ChunkResult[]): string {
  const failures = results
    .filter((r) => r.status !== "ok")
    .slice(0, 6)
    .map((r) => `${r.chunk.id}: ${r.code ?? "error"}${r.error ? ` — ${r.error.slice(0, 140)}` : ""}`)
    .join("; ");
  return (
    "[kono-host] No chunk of this request produced an answer, so nothing was fabricated. " +
    `Chunks attempted: ${results.length}. ${failures || "No failure detail was recorded."} ` +
    "Retry, or check GET /health for live endpoint coverage."
  );
}
