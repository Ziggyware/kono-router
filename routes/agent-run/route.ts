import { operationalNumber } from "../../engine/operational-settings.ts";
import { DEFAULT_AGENT_MODEL_ID } from "../../constants.ts";
import { SSE_HEADERS, honoApp, kv } from "../../state.ts";
import { DegradedError, internalChat, parsePlan, parseVerdict, toolName } from "./internal.ts";
import type { ChatCtx, ChatMessage, Hooks, RunState, Step, Subtask, ToolExec } from "./internal.ts";

// ---------------------------------------------------------------------------
// The run itself. Mutates `state` (plan / steps / chatCalls) as it goes so a
// failed run can still report honest partial progress.
// ---------------------------------------------------------------------------

async function executeRun(args: {
  c: ChatCtx;
  goal: string;
  model: string;
  signal?: AbortSignal;
  state: RunState;
  hooks?: Hooks;
}): Promise<{ output: string; model: string }> {
  const { c, goal, model, signal, state, hooks } = args;
  const call = (messages: ChatMessage[], tools?: string) => {
    state.chatCalls++;
    return internalChat(c, { model, messages, signal, tools });
  };
  const timed = async <T>(name: string, fn: () => Promise<{ value: T; tools?: ToolExec[] }>): Promise<T> => {
    hooks?.stepStarted?.(name);
    const t0 = performance.now();
    try {
      const { value, tools } = await fn();
      const step: Step = { name, status: "completed", ms: Math.round(performance.now() - t0) };
      if (tools && tools.length) step.tools_executed = tools;
      state.steps.push(step);
      hooks?.stepFinished?.(step);
      return value;
    } catch (err) {
      const step: Step = { name, status: "failed", ms: Math.round(performance.now() - t0) };
      state.steps.push(step);
      hooks?.stepFinished?.(step);
      throw err;
    }
  };

  // PLAN ————————————————————————————————————————————————————————————————
  const planText = await timed("plan", async () => ({ value: (await call([
    {
      role: "system",
      content: "You are a planning agent. Split the user's goal into at most 4 INDEPENDENT subtasks " +
        "that can be executed in parallel and later combined. Respond with ONLY a JSON object: " +
        '{"subtasks":[{"title":"short title","detail":"self-contained instructions"}]}. No prose.',
    },
    { role: "user", content: goal },
  ])).content }));
  state.plan = parsePlan(planText, goal);

  // WORKERS —————————————————————————————————————————————————————————————
  type WorkerOut = { subtask: Subtask; content: string; tools: ToolExec[] };
  const runWorker = (subtask: Subtask, stepName: string): Promise<WorkerOut> =>
    timed(stepName, async () => {
      const r = await call([
        {
          role: "system",
          content: "You are a worker agent executing one subtask of a larger goal. " +
            "Do the work with the workspace tools — that is where the result lives; do not describe what you would do. Return a complete, self-contained result for your subtask only.",
        },
        { role: "user", content: `Goal: ${goal}\n\nYour subtask: ${subtask.title} — ${subtask.detail}` },
      ], "auto");
      return { value: { subtask, content: r.content, tools: r.toolsExecuted }, tools: r.toolsExecuted };
    });
  const workers: WorkerOut[] = await Promise.all(
    state.plan.map((s) => runWorker(s, `worker:${s.id}`)),
  );
  const combined = () =>
    workers.map((w) => `## ${w.subtask.id} — ${w.subtask.title}\n${w.content}`).join("\n\n");

  // VERIFY (+ one bounded retry of the failed workers) ————————————————————
  const verdictText = await timed("verify", async () => ({ value: (await call([
    {
      role: "system",
      content: "You are a strict verifier. Judge whether the combined worker output fully and " +
        'correctly satisfies the goal. Respond with ONLY a JSON object: {"verdict":"pass"} or ' +
        '{"verdict":"fail","failed":["st_1"],"notes":"what is wrong"}. No prose.',
    },
    { role: "user", content: `Goal: ${goal}\n\nCombined worker output:\n${combined()}` },
  ])).content }));
  const verdict = parseVerdict(verdictText, state.plan);
  if (verdict.fail) {
    const targets = state.plan.filter((s) => verdict.failedIds.includes(s.id));
    const retried = await Promise.all(targets.map((s) => runWorker(s, `retry:${s.id}`)));
    for (const r of retried) {
      const i = workers.findIndex((w) => w.subtask.id === r.subtask.id);
      if (i >= 0) workers[i] = r;
    }
  }

  // SYNTHESIZE ——————————————————————————————————————————————————————————
  const synth = await timed("synthesize", async () => {
    const r = await call([
      {
        role: "system",
        content: "You are the synthesis agent. Using the verified worker results, write the final " +
          "answer to the user's goal. Be complete and direct; do not mention the internal process.",
      },
      { role: "user", content: `Goal: ${goal}\n\nWorker results:\n${combined()}` },
    ]);
    return { value: r, tools: r.toolsExecuted };
  });
  return { output: synth.content, model: synth.model };
}

// Best-effort run record in KV (inspectable later; never blocks the answer).
function persistRun(runId: string, record: Record<string, unknown>): void {
  kv.set(["agent_runs", runId], record, { expireIn: 7 * 86_400_000 }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

export function registerAgentRun() {
  honoApp.post("/v1/agent/run", async (c) => {
    const body = await c.req.json().catch(() => ({})) as {
      input?: unknown;
      messages?: unknown;
      model?: unknown;
      stream?: unknown;
    };

    // Goal: explicit input wins, else the last user message's content.
    let goal = typeof body.input === "string" ? body.input.trim() : "";
    if (!goal && Array.isArray(body.messages)) {
      for (let i = body.messages.length - 1; i >= 0; i--) {
        const m = body.messages[i] as { role?: unknown; content?: unknown };
        if (m?.role === "user" && typeof m.content === "string") {
          goal = m.content.trim();
          break;
        }
      }
    }
    if (!goal) {
      return c.json({ error: { message: "input (or a user message) is required" } }, 400);
    }
    const model = typeof body.model === "string" && body.model ? body.model : DEFAULT_AGENT_MODEL_ID;
    const runId = `run_${crypto.randomUUID()}`;
    const state: RunState = { plan: [], steps: [], chatCalls: 0 };
    const wantsStream = body.stream === true ||
      (c.req.header("accept") ?? "").includes("text/event-stream");

    // ——— Non-streaming: run to completion, answer once. ———————————————————
    if (!wantsStream) {
      try {
        const { output, model: outModel } = await executeRun({
          c, goal, model, signal: c.req.raw.signal, state,
        });
        const result = {
          id: runId,
          object: "agent.run",
          status: "completed",
          model: outModel,
          output,
          plan: { subtasks: state.plan },
          steps: state.steps,
          usage: { chat_calls: state.chatCalls },
        };
        persistRun(runId, result);
        return c.json(result);
      } catch (err) {
        const degraded = err instanceof DegradedError;
        const failed = {
          id: runId,
          object: "agent.run",
          status: "failed",
          model,
          output: null,
          error: degraded ? "upstream_degraded" : "run_failed",
          plan: { subtasks: state.plan },
          steps: state.steps,
          usage: { chat_calls: state.chatCalls },
        };
        persistRun(runId, failed);
        return c.json(failed);
      }
    }

    // ——— Streaming: AG-UI events over SSE (traces.ts stream pattern). ——————
    // Tool events are synthesized AFTER each step's chat call returns, from
    // that call's kono.tools_executed, labeled in order — by design, since
    // the in-process chat call only reports tools once it completes.
    const enc = new TextEncoder();
    const ac = new AbortController();
    let stop = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const send = (s: string) => {
          try {
            ctrl.enqueue(enc.encode(s));
          } catch {
            stop();
          }
        };
        const sendEvent = (ev: Record<string, unknown>) => send(`data: ${JSON.stringify(ev)}\n\n`);
        const hb = setInterval(() => send(": hb\n\n"), operationalNumber("KONO_AGENT_HEARTBEAT_MS"));
        stop = () => {
          clearInterval(hb);
          ac.abort();
        };
        c.req.raw.signal.addEventListener("abort", () => {
          stop();
          try {
            ctrl.close();
          } catch { /* already closed */ }
        }, { once: true });

        const hooks: Hooks = {
          stepStarted: (name) => sendEvent({ type: "STEP_STARTED", stepName: name }),
          stepFinished: (step) => {
            sendEvent({ type: "STEP_FINISHED", stepName: step.name });
            (step.tools_executed ?? []).forEach((t, i) => {
              const toolCallId = `${runId}-${step.name}-${i}`;
              sendEvent({ type: "TOOL_CALL_START", toolCallId, toolCallName: toolName(t) });
              sendEvent({
                type: "TOOL_CALL_RESULT",
                toolCallId,
                content: JSON.stringify({ ok: t.ok ?? true, ms: t.ms ?? 0 }),
              });
            });
          },
        };

        (async () => {
          sendEvent({ type: "RUN_STARTED", threadId: runId, runId });
          try {
            const { output, model: outModel } = await executeRun({
              c, goal, model, signal: ac.signal, state, hooks,
            });
            const messageId = `${runId}-msg`;
            sendEvent({ type: "TEXT_MESSAGE_START", messageId });
            sendEvent({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: output });
            sendEvent({ type: "TEXT_MESSAGE_END", messageId });
            persistRun(runId, {
              id: runId, object: "agent.run", status: "completed", model: outModel,
              output, steps: state.steps, usage: { chat_calls: state.chatCalls },
            });
            sendEvent({ type: "RUN_FINISHED", threadId: runId, runId, result: { output } });
          } catch (err) {
            const degraded = err instanceof DegradedError;
            sendEvent({
              type: "RUN_ERROR",
              message: degraded ? "upstream_degraded" : (err instanceof Error ? err.message : "run_failed"),
              code: degraded ? "upstream_degraded" : "run_failed",
            });
          } finally {
            clearInterval(hb);
            try {
              ctrl.close();
            } catch { /* already closed */ }
          }
        })();
      },
      cancel: () => stop(),
    });
    return new Response(stream, { headers: SSE_HEADERS });
  });
}
