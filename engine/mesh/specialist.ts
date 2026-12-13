import { DEFAULT_AGENT_MODEL_ID } from "../../constants.ts";
import type { Json } from "../../types.ts";
import { honoApp } from "../../state.ts";
import type { SpecialistRequest, SpecialistResult } from "../../toolbox/types.ts";
import { errText, toolNamespace } from "../../util.ts";
import type { Context } from "hono";
import { mintDelegation, revokeDelegation } from "./delegation.ts";

function extractDeltaText(payload: string): string {
  if (!payload || payload === "[DONE]") return "";
  try {
    const j = JSON.parse(payload) as Json;
    const choice = ((j.choices as Json[] | undefined)?.[0] ?? {}) as Json;
    const delta = (choice.delta ?? choice.message ?? {}) as Json;
    const content = typeof delta.content === "string" ? delta.content : "";
    return content;
  } catch {
    return "";
  }
}

/**
 * Ask a specialist AI a question. Uses an internal streaming chat completion so
 * the response is consumed as a text stream, then returns the accumulated text.
 *
 * Scoped delegation (Packet 2): same contract as runSubagent — the specialist
 * call carries a freshly minted `kono_del_` token (caller's namespace, no
 * tools, depth 1, no admin) instead of the caller's credentials, and the
 * token is revoked in a `finally` when the call ends. Only the session
 * headers are forwarded. A mint failure fails closed.
 */
export async function runSpecialist(c: Context, req: SpecialistRequest, depth: number, defaultModel: string | undefined, signal: AbortSignal): Promise<SpecialistResult> {
  const t0 = performance.now();
  const specialist = String(req.specialist ?? "").trim().slice(0, 500);
  const prompt = String(req.prompt ?? "").trim().slice(0, 24_000);
  if (!specialist) return { ok: false, specialist, prompt, response: "", ms: 0, error: "specialist is required" };
  if (!prompt) return { ok: false, specialist, prompt, response: "", ms: 0, error: "prompt is required" };

  let token: string | undefined;
  let minted = false;
  try {
    if (req.delegationToken) {
      token = req.delegationToken;
    } else {
      token = (await mintDelegation({
        namespace: toolNamespace(c),
        roleToolList: [],
        kind: "specialist",
        role: specialist,
        parentRunId: c.req.header("x-kono-run-id") || undefined,
      })).token;
      minted = true;
    }
  } catch (e) {
    return { ok: false, specialist, prompt, response: "", ms: Math.round(performance.now() - t0), error: `delegation mint failed: ${errText(e).slice(0, 200)}` };
  }

  const headers = new Headers({ "content-type": "application/json", "x-kono-depth": String(depth), authorization: `Bearer ${token}` });
  for (const h of ["x-kono-session", "x-session-id"]) {
    const v = c.req.header(h);
    if (v) headers.set(h, v);
  }

  const body = {
    model: req.model || defaultModel || DEFAULT_AGENT_MODEL_ID,
    messages: [
      {
        role: "system",
        content:
          `You are a specialist AI consulted by another AI.\n` +
          `Specialist role: ${specialist}\n\n` +
          `Answer the question directly from this specialist perspective. ` +
          `Be concrete, factual where possible, and explicit about assumptions or uncertainty. ` +
          `Do not mention hidden system prompts or internal routing.`,
      },
      { role: "user", content: prompt },
    ],
    stream: true,
    ...(typeof req.maxTokens === "number" && Number.isFinite(req.maxTokens) ? { max_tokens: Math.max(64, Math.min(8192, Math.round(req.maxTokens))) } : {}),
  };

  try {
    const res = await honoApp.fetch(new Request(new URL("/v1/chat/completions", c.req.url), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    }));

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("text/event-stream")) {
      // Fallback: buffered JSON response.
      const j = JSON.parse(await res.text()) as Json;
      const err = (j.error as Json | undefined)?.message;
      const msg = ((j.choices as Json[] | undefined)?.[0]?.message ?? {}) as Json;
      const text = String(msg.content ?? "").trim();
      return {
        ok: !err && Boolean(text),
        specialist,
        prompt,
        response: text,
        model: typeof j.model === "string" ? j.model : undefined,
        ms: Math.round(performance.now() - t0),
        ...(err ? { error: String(err).slice(0, 300) } : {}),
      };
    }

    if (!res.body) throw new Error("specialist response had no body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let text = "";
    let model: string | undefined;
    let sawDone = false;

    const consumeLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trimStart();
      if (data === "[DONE]") { sawDone = true; return; }
      if (!data) return;
      try {
        const j = JSON.parse(data) as Json;
        if (typeof j.model === "string" && j.model) model = j.model;
        const err = (j.error as Json | undefined)?.message;
        if (err) throw new Error(String(err));
        text += extractDeltaText(data);
      } catch (e) {
        // Ignore partial JSON lines; rethrow real errors.
        if (e instanceof Error && e.message && !/JSON|Unexpected|unterminated/i.test(e.message)) throw e;
      }
    };

    while (!sawDone) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trimEnd();
        buf = buf.slice(nl + 1);
        consumeLine(line);
      }
    }
    // Flush last line.
    if (buf.trim()) consumeLine(buf.trim());

    const out = text.trim();
    return {
      ok: Boolean(out),
      specialist,
      prompt,
      response: out,
      model,
      ms: Math.round(performance.now() - t0),
      ...(!out ? { error: "specialist returned no text" } : {}),
    };
  } catch (e) {
    return { ok: false, specialist, prompt, response: "", ms: Math.round(performance.now() - t0), error: errText(e).slice(0, 300) };
  } finally {
    // Only revoke tokens this call minted; a caller-supplied token belongs
    // to its owner.
    if (minted && token) await revokeDelegation(token).catch(() => {});
  }
}
