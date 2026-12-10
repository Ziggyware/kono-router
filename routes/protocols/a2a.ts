import { operationalNumber } from "../../engine/operational-settings.ts";
import { DEFAULT_MODEL_ID } from "../../constants.ts";
import { SSE_HEADERS, kv } from "../../state.ts";
import { TASK_KEY, TERMINAL_STATES, authGate, internalCall, isDegraded, isNotification, ownerKey, parseRpc, rpcErr, rpcOk } from "./shared.ts";
import type { Ctx, Json } from "./shared.ts";

// ---------------------------------------------------------------------------
// Endpoint 3 — A2A JSON-RPC. Tasks persist in KV (24h TTL, refreshed on every
// write, writes only on state transitions); runners live in a module-level
// registry so tasks/cancel can abort in-flight work. Terminal states are
// sticky: a cancel that lands mid-run wins over the runner's result.
// ---------------------------------------------------------------------------
type AgentTask = {
  id: string;
  contextId: string;
  owner: string;
  state: string;
  artifacts: Json[];
  model: string | null;
  degraded: boolean;
  createdAt: number;
  updatedAt: number;
  history: Json[];
  message?: Json;
};

const RUNNERS = new Map<string, AbortController>();

async function persistTask(task: AgentTask): Promise<void> {
  task.updatedAt = Date.now();
  await kv.set([TASK_KEY, task.id], task, { expireIn: operationalNumber("KONO_PROTOCOL_RETENTION_MS") });
}

async function loadTask(id: string): Promise<AgentTask | null> {
  const v = (await kv.get([TASK_KEY, id])).value as AgentTask | null;
  return v && typeof v === "object" ? v : null;
}

function publicTask(t: AgentTask): Json {
  const status: Json = { state: t.state, timestamp: new Date(t.updatedAt).toISOString() };
  if (t.message) status.message = t.message;
  return {
    id: t.id,
    contextId: t.contextId,
    status,
    artifacts: t.artifacts,
    history: t.history ?? [],
    metadata: { model: t.model, degraded: t.degraded },
  };
}

// Runs a task submitted → working → (completed | failed | canceled). `emit`,
// when given (message/stream), receives status-update / artifact-update
// result objects; the final status-update is emitted exactly once, here.
async function runTask(c: Ctx, task: AgentTask, text: string, ctrl: AbortController, emit?: (ev: Json) => void): Promise<AgentTask> {
  RUNNERS.set(task.id, ctrl);
  const statusFrame = (state: string, final: boolean) =>
    emit?.({ kind: "status-update", taskId: task.id, contextId: task.contextId, status: { state }, final });
  try {
    task.state = "working";
    await persistTask(task);
    statusFrame("working", false);
    try {
      const res = await internalCall(c, "/v1/chat/completions", {
        model: task.model ?? DEFAULT_MODEL_ID,
        messages: [{ role: "user", content: text }],
        tools: "auto",
      }, ctrl.signal);
      const j = await res.json().catch(() => null) as Json | null;
      if (ctrl.signal.aborted) {
        task.state = "canceled";
      } else if (res.status >= 400 || isDegraded(res, j)) {
        task.state = "failed";
        task.degraded = isDegraded(res, j);
      } else {
        const msg = (j?.choices as Json[] | undefined)?.[0]?.message as Json | undefined;
        const actual = typeof j?.model === "string" ? j.model : task.model;
        task.model = actual ?? null;
        task.artifacts = [{
          artifactId: crypto.randomUUID(),
          parts: [{ type: "text", text: typeof msg?.content === "string" ? msg.content : "" }],
          metadata: { model: actual ?? null },
        }];
        task.state = "completed";
      }
    } catch {
      task.state = ctrl.signal.aborted ? "canceled" : "failed";
    }
    if (task.state === "failed") {
      // Never relay the degradation body as if it were a model answer.
      task.message = { role: "agent", parts: [{ type: "text", text: "upstream degraded: no model answer was produced" }] };
    }
    // Terminal-state stickiness: if a cancel persisted while we ran, it wins.
    const cur = await loadTask(task.id);
    if (cur && cur.state === "canceled" && task.state !== "canceled") {
      statusFrame("canceled", true);
      return cur;
    }
    await persistTask(task);
    if (task.state === "completed" && task.artifacts[0]) {
      emit?.({ kind: "artifact-update", taskId: task.id, contextId: task.contextId, artifact: task.artifacts[0] });
    }
    statusFrame(task.state, true);
    return task;
  } finally {
    RUNNERS.delete(task.id);
  }
}

// Shared message/send validation + task creation. Returns either an error
// response, an existing task to return as-is (idempotent resend), or a fresh
// submitted task plus its extracted text.
async function prepareSend(c: Ctx, rpc: Json): Promise<{ error: Response } | { existing: AgentTask } | { task: AgentTask; text: string }> {
  const params = (rpc.params ?? {}) as Json;
  const msg = params.message as Json | undefined;
  if (!msg || !Array.isArray(msg.parts)) return { error: rpcErr(rpc.id, -32602, "message with parts is required") };
  let text = "";
  for (const p of msg.parts as Json[]) {
    if (p?.type === "text") text += typeof p.text === "string" ? p.text : "";
    else if (p?.type === "file" || p?.type === "data") return { error: rpcErr(rpc.id, -32602, "only text parts are supported") };
  }
  text = text.trim();
  if (!text) return { error: rpcErr(rpc.id, -32602, "message text is empty") };
  const owner = await ownerKey(c);
  const taskId = typeof params.id === "string" && params.id ? params.id : crypto.randomUUID();
  const existing = await loadTask(taskId);
  if (existing) {
    if (existing.owner !== owner) return { error: rpcErr(rpc.id, -32602, "task id already exists") };
    return { existing };
  }
  const meta = (params.metadata ?? {}) as Json;
  const task: AgentTask = {
    id: taskId,
    contextId: typeof params.contextId === "string" && params.contextId ? params.contextId : crypto.randomUUID(),
    owner,
    state: "submitted",
    artifacts: [],
    model: typeof meta.model === "string" && meta.model ? meta.model : DEFAULT_MODEL_ID,
    degraded: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    history: [msg],
  };
  await persistTask(task);
  return { task, text };
}

async function a2aSend(c: Ctx, rpc: Json): Promise<Response> {
  const prep = await prepareSend(c, rpc);
  if ("error" in prep) return prep.error;
  if ("existing" in prep) return rpcOk(rpc.id, publicTask(prep.existing));
  const done = await runTask(c, prep.task, prep.text, new AbortController());
  return rpcOk(rpc.id, publicTask(done));
}

// message/stream: same run as message/send, framed as JSON-RPC SSE events.
// Exactly one terminal frame is guaranteed, even on error.
function a2aSendStream(c: Ctx, rpc: Json, prep: { existing?: AgentTask; task?: AgentTask; text?: string }): Response {
  const enc = new TextEncoder();
  const ctrl = new AbortController();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(streamCtrl) {
      let terminalSent = false;
      const send = (result: Json) => {
        if (result.final === true) terminalSent = true;
        try {
          streamCtrl.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? null, result })}\n\n`));
        } catch { /* client gone */ }
      };
      const onAbort = () => ctrl.abort();
      c.req.raw.signal.addEventListener("abort", onAbort, { once: true });
      stop = () => c.req.raw.signal.removeEventListener("abort", onAbort);
      (async () => {
        try {
          if (prep.existing) {
            const t = prep.existing;
            if (t.state === "completed" && t.artifacts[0]) {
              send({ kind: "artifact-update", taskId: t.id, contextId: t.contextId, artifact: t.artifacts[0] });
            }
            send({ kind: "status-update", taskId: t.id, contextId: t.contextId, status: { state: t.state }, final: true });
          } else if (prep.task && prep.text !== undefined) {
            send({ kind: "status-update", taskId: prep.task.id, contextId: prep.task.contextId, status: { state: "submitted" }, final: false });
            await runTask(c, prep.task, prep.text, ctrl, send);
          }
        } catch {
          // fall through: the finally below guarantees the terminal frame
        } finally {
          if (!terminalSent) {
            send({ kind: "status-update", taskId: prep.task?.id ?? prep.existing?.id ?? "", contextId: prep.task?.contextId ?? prep.existing?.contextId ?? "", status: { state: "failed" }, final: true });
          }
          stop();
          try { streamCtrl.close(); } catch { /* already closed */ }
        }
      })();
    },
    cancel: () => {
      ctrl.abort();
      stop();
    },
  });
  return new Response(body, { headers: SSE_HEADERS });
}

// tasks/resubscribe: replay the current state for terminal tasks; for a
// working task, poll KV every second and emit on change until terminal.
function a2aResubscribe(c: Ctx, rpc: Json, task: AgentTask): Response {
  const enc = new TextEncoder();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(streamCtrl) {
      let stopped = false;
      const send = (state: string, final: boolean) => {
        try {
          streamCtrl.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? null, result: { kind: "status-update", taskId: task.id, contextId: task.contextId, status: { state }, final } })}\n\n`));
        } catch { /* client gone */ }
      };
      const close = () => {
        stop();
        try { streamCtrl.close(); } catch { /* already closed */ }
      };
      stop = () => { stopped = true; };
      c.req.raw.signal.addEventListener("abort", close, { once: true });
      (async () => {
        if (TERMINAL_STATES.has(task.state)) {
          send(task.state, true);
          close();
          return;
        }
        let last = task.state;
        send(last, false);
        const deadline = Date.now() + 600_000; // 10 min cap
        while (!stopped && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, operationalNumber("KONO_PROTOCOL_TASK_POLL_MS")));
          if (stopped) break;
          const cur = await loadTask(task.id).catch(() => null);
          if (!cur) { send("failed", true); close(); return; }
          if (cur.state !== last) {
            last = cur.state;
            send(last, TERMINAL_STATES.has(last));
            if (TERMINAL_STATES.has(last)) { close(); return; }
          }
        }
        if (!stopped) { send(last, true); close(); }
      })();
    },
    cancel: () => stop(),
  });
  return new Response(body, { headers: SSE_HEADERS });
}

// Loads a task for tasks/get / tasks/cancel / tasks/resubscribe with the
// owner check folded in: unknown and foreign-owned both read as TaskNotFound.
async function loadOwnedTask(c: Ctx, rpc: Json): Promise<{ task: AgentTask } | { error: Response }> {
  const params = (rpc.params ?? {}) as Json;
  if (typeof params.id !== "string" || !params.id) return { error: rpcErr(rpc.id, -32602, "params.id is required") };
  const task = await loadTask(params.id);
  if (!task || task.owner !== await ownerKey(c)) return { error: rpcErr(rpc.id, -32001, "TaskNotFound") };
  return { task };
}

export async function handleA2a(c: Ctx): Promise<Response> {
  const parsed = await parseRpc(c);
  if ("error" in parsed) return parsed.error;
  const rpc = parsed.rpc;
  if (isNotification(rpc)) return new Response(null, { status: 202 });
  const gate = authGate(c);
  if (gate) return gate;
  switch (rpc.method) {
    case "message/send":
      return await a2aSend(c, rpc);
    case "message/stream": {
      const prep = await prepareSend(c, rpc);
      if ("error" in prep) return prep.error;
      return a2aSendStream(c, rpc, prep);
    }
    case "tasks/get": {
      const got = await loadOwnedTask(c, rpc);
      return "error" in got ? got.error : rpcOk(rpc.id, publicTask(got.task));
    }
    case "tasks/cancel": {
      const got = await loadOwnedTask(c, rpc);
      if ("error" in got) return got.error;
      const task = got.task;
      if (TERMINAL_STATES.has(task.state)) return rpcOk(rpc.id, publicTask(task));
      RUNNERS.get(task.id)?.abort();
      task.state = "canceled";
      await persistTask(task);
      return rpcOk(rpc.id, publicTask(task));
    }
    case "tasks/resubscribe": {
      const got = await loadOwnedTask(c, rpc);
      if ("error" in got) return got.error;
      return a2aResubscribe(c, rpc, got.task);
    }
    default:
      return rpcErr(rpc.id, -32601, "Method not found");
  }
}
