/** Multi-agent plan/worker/synthesize runner — see routes/agent-run/*.ts. */

import { honoApp } from "../../state.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ChatMessage = { role: string; content: string };

export type ToolExec = Record<string, unknown>;

type ChatResult = {
  content: string;
  model: string;
  degraded: boolean;
  toolsExecuted: ToolExec[];
};

export type Subtask = { id: string; title: string; detail: string };

export type Step = {
  name: string;
  status: "completed" | "failed";
  ms: number;
  tools_executed?: ToolExec[];
};

export type RunState = {
  plan: Subtask[];
  steps: Step[];
  chatCalls: number;
};

export type Hooks = {
  stepStarted?: (name: string) => void;
  stepFinished?: (step: Step) => void;
};

// Minimal structural view of the Hono context this module needs.
export type ChatCtx = {
  req: {
    header: (name: string) => string | undefined;
    raw: { signal: AbortSignal };
  };
};

/** A sub-call came back degraded — no upstream really answered. */
export class DegradedError extends Error {
  readonly code = "upstream_degraded";
  constructor() {
    super("upstream_degraded");
    this.name = "DegradedError";
  }
}

// ---------------------------------------------------------------------------
// Internal chat call — the canonical sibling-module contract (see ops.ts).
// Forwards ONLY the caller's identity/billing headers, the request's
// traceparent when present, a normalized x-forwarded-for, and an incremented
// x-kono-depth so nested runs stay visible (and bounded) downstream.
// ---------------------------------------------------------------------------

export async function internalChat(
  c: ChatCtx,
  opts: { model: string; messages: ChatMessage[]; signal?: AbortSignal; tools?: string },
): Promise<ChatResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const h of ["authorization", "x-admin-secret", "x-kono-session", "x-session-id"]) {
    const v = c.req.header(h);
    if (v) headers[h] = v;
  }
  const traceparent = c.req.header("traceparent");
  if (traceparent) headers["traceparent"] = traceparent;
  headers["x-forwarded-for"] = c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0].trim() || "127.0.0.1";
  const depth = Number.parseInt(c.req.header("x-kono-depth") ?? c.req.header("x-nokey-depth") ?? "0", 10);
  headers["x-kono-depth"] = String((Number.isFinite(depth) ? depth : 0) + 1);

  const payload: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: false,
  };
  if (opts.tools) payload.tools = opts.tools;

  const res = await honoApp.request("/v1/chat/completions", {
    method: "POST",
    headers,
    signal: opts.signal,
    body: JSON.stringify(payload),
  });
  if (res.status !== 200) {
    throw new Error(`chat call failed: HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  if (res.headers.get("x-kono-degraded")) throw new DegradedError();
  const j = await res.json() as {
    model?: unknown;
    choices?: Array<{ message?: { content?: unknown } }>;
    kono?: { degraded?: unknown; tools_executed?: unknown };
  };
  if (j.kono?.degraded === true) throw new DegradedError();
  const content = j.choices?.[0]?.message?.content;
  return {
    content: typeof content === "string" ? content : "",
    model: typeof j.model === "string" ? j.model : opts.model,
    degraded: false,
    toolsExecuted: Array.isArray(j.kono?.tools_executed) ? j.kono.tools_executed as ToolExec[] : [],
  };
}

// ---------------------------------------------------------------------------
// Small parsing helpers. Model output is untrusted text: a bad plan falls
// back to "just do the goal", a bad verdict counts as a pass — a formatting
// slip by one sub-call must never fail the whole run.
// ---------------------------------------------------------------------------

function extractJson(text: string): Record<string, unknown> | null {
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(s) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(text.trim());
  if (direct) return direct;
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  return a >= 0 && b > a ? tryParse(text.slice(a, b + 1)) : null;
}

export function parsePlan(text: string, goal: string): Subtask[] {
  const parsed = extractJson(text);
  const raw = Array.isArray(parsed?.subtasks) ? parsed.subtasks : [];
  const subtasks: Subtask[] = [];
  for (const item of raw.slice(0, 4)) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const title = typeof o.title === "string" && o.title.trim() ? o.title.trim() : "";
    const detail = typeof o.detail === "string" && o.detail.trim() ? o.detail.trim() : title;
    if (!detail) continue;
    subtasks.push({ id: `st_${subtasks.length + 1}`, title: title || detail.slice(0, 80), detail });
  }
  // Fallback: one subtask that IS the goal — the run proceeds, just un-split.
  return subtasks.length ? subtasks : [{ id: "st_1", title: "Complete the goal", detail: goal }];
}

export function parseVerdict(text: string, plan: Subtask[]): { fail: boolean; failedIds: string[] } {
  const parsed = extractJson(text);
  if (!parsed) return { fail: false, failedIds: [] }; // unparseable → pass
  const verdict = typeof parsed.verdict === "string" ? parsed.verdict.toLowerCase() : "";
  const fail = verdict === "fail" || verdict === "failed" || parsed.pass === false;
  if (!fail) return { fail: false, failedIds: [] };
  const ids = Array.isArray(parsed.failed)
    ? parsed.failed.filter((x): x is string => typeof x === "string" && plan.some((s) => s.id === x))
    : [];
  // A fail with no named culprits re-runs everything once — still in budget.
  return { fail: true, failedIds: ids.length ? ids : plan.map((s) => s.id) };
}

export function toolName(t: ToolExec): string {
  return typeof t.name === "string" ? t.name : typeof t.tool === "string" ? t.tool : "unknown_tool";
}
