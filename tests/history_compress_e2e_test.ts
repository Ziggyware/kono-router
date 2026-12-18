// deno-lint-ignore-file no-explicit-any
/**
 * End-to-end history compression + adaptive thinking wiring: an over-budget
 * chat transcript is compressed in place before dispatch (the upstream
 * payload carries the rolling digest, the anchor and the newest turn, inside
 * the token budget), and the root trace records `router_think` and
 * `history_compress`. Fully mocked upstream — no external network.
 */
import { app } from "../main.ts";
import { getTrace } from "../trace.ts";
import { registryResponse } from "./registry_fixture.ts";
import { DIGEST_HEADER, estimateHistoryTokens } from "../engine/history-compress.ts";

const realFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let healthyUrl = "";
async function pickHealthyUrl(): Promise<string> {
  if (healthyUrl) return healthyUrl;
  const data = await (await registryResponse()).json();
  const list = data.data as Array<{ url: string }>;
  healthyUrl = list[Math.floor(list.length * 0.63)]?.url ?? list[0].url;
  return healthyUrl;
}

const AUTH: Record<string, string> = {
  authorization: `Bearer ${Deno.env.get("ROUTER_API_KEY") ?? "testkey"}`,
};

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

test("over-budget history reaches the upstream compressed; router_think and history_compress are traced", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!init || init.method !== "POST") return Promise.resolve(jsonResponse({ data: [] }));
    if (url !== good) return Promise.resolve(jsonResponse({ error: "dead" }, 503));
    const payload = JSON.parse(String(init.body));
    seen.push(payload);
    return Promise.resolve(jsonResponse({
      id: "mock",
      object: "chat.completion",
      created: 1,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "compressed and answered" } }],
    }));
  }) as typeof globalThis.fetch;
  try {
    // ~90k tokens of history: far past the default 40k-token budget.
    const history: any[] = [
      { role: "system", content: "You are a router policy." },
      { role: "user", content: "FIRST TASK: keep this anchor verbatim." },
    ];
    for (let i = 0; i < 80; i++) {
      history.push({ role: "user", content: `turn ${i}: ` + "long context filler ".repeat(120) });
      history.push({ role: "assistant", content: `reply ${i}: ` + "long context filler ".repeat(120) });
    }
    history.push({ role: "user", content: "FINAL: summarize the status." });

    const res = await app.fetch(new Request("https://router.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH },
      body: JSON.stringify({ model: "free:auto", stream: false, messages: history }),
    }));
    if (res.status !== 200) throw new Error(`status ${res.status}: ${await res.text()}`);
    const data = await res.json() as any;
    if (data.choices?.[0]?.message?.content !== "compressed and answered") {
      throw new Error(`unexpected completion: ${JSON.stringify(data).slice(0, 300)}`);
    }
    if (seen.length !== 1) throw new Error(`expected exactly 1 upstream call, saw ${seen.length}`);

    const sent = seen[0].messages as any[];
    if (sent.length >= history.length) throw new Error(`history not reduced: ${sent.length} >= ${history.length}`);
    const tokens = estimateHistoryTokens(sent);
    if (tokens > 40_000 + 2_000) throw new Error(`upstream prompt not inside budget: ~${tokens} tokens`);
    if (!sent.some((m) => m.role === "system" && String(m.content).startsWith(DIGEST_HEADER))) {
      throw new Error("rolling digest missing from the upstream payload");
    }
    if (!sent.some((m) => m.role === "user" && String(m.content) === "FIRST TASK: keep this anchor verbatim.")) {
      throw new Error("first user turn (anchor) lost");
    }
    if (String(sent[sent.length - 1].content) !== "FINAL: summarize the status.") {
      throw new Error("newest turn lost");
    }
    if (!sent.some((m) => m.role === "system" && String(m.content).includes("EXECUTION CONTRACT"))) {
      throw new Error("request policy must stay the leading contract");
    }

    const traceId = data.kono?.trace_id;
    if (!traceId) throw new Error("no trace id in response");
    const spans = getTrace(traceId)?.spans ?? [];
    const events = spans.flatMap((s) => s.events ?? []);
    if (!events.some((e) => e.name === "router_think")) throw new Error("router_think event missing from trace");
    const compress = events.find((e) => e.name === "history_compress");
    if (!compress) throw new Error("history_compress event missing from trace");
    const attrs = compress.attrs ?? {};
    if (Number(attrs.after_tokens) > 40_000 + 2_000) throw new Error(`traced after_tokens out of budget: ${attrs.after_tokens}`);
    if (Number(attrs.before_tokens) <= Number(attrs.after_tokens)) throw new Error("compression must reduce traced tokens");
  } finally {
    globalThis.fetch = realFetch;
  }
});
