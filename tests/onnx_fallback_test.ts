/**
 * Local ONNX fallback — the answer produced when every provider fails
 * (or when "Only use ONNX" is set). No network, no real model: the
 * generator is injected, and engines are stubbed.
 */
import { assert, assertEquals } from "./_vendor/std_assert.ts";

function assertThrows(fn: () => unknown, _ctor: unknown, match?: string): Error {
  try { fn(); } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (match && !message.includes(match)) throw new Error(`expected "${match}" in "${message}"`);
    return error as Error;
  }
  throw new Error("expected an error to be thrown");
}
import {
  onnxEnvSettings,
  onnxEffectiveSettings,
  onnxFallbackEnabled,
  onnxLocalOnly,
  updateOnnxConfig,
  resetOnnxConfig,
  onnxConfigView,
  ONNX_MODEL_CATALOG,
  ONNX_DTYPES,
  ONNX_DEFAULT_MODEL,
} from "../engine/onnx-config.ts";
import {
  flattenTranscript,
  onnxGenerate,
  __setOnnxGeneratorForTests,
  onnxSse,
  onnxFallbackMeta,
  type FallbackOpts,
} from "../engine/onnx-chat.ts";

const envKeys = [
  "KONO_ONNX_ENABLED", "KONO_ONNX_ONLY", "KONO_ONNX_MODEL", "KONO_ONNX_DTYPE",
  "KONO_ONNX_MAX_NEW_TOKENS", "KONO_ONNX_TEMPERATURE", "KONO_ONNX_TOP_P", "KONO_ONNX_TOP_K",
  "KONO_ONNX_REPETITION_PENALTY", "KONO_ONNX_MAX_INPUT_CHARS", "KONO_ONNX_LOAD_TIMEOUT_MS",
  "KONO_ONNX_INFER_TIMEOUT_MS", "KONO_ONNX_IDLE_UNLOAD_MS", "KONO_ONNX_SEED",
] as const;

function withEnv(overrides: Record<string, string | undefined>, fn: () => void) {
  const saved = new Map(envKeys.map((k) => [k, Deno.env.get(k)]));
  for (const key of envKeys) Deno.env.delete(key);
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined) Deno.env.set(k, v);
  try { fn(); } finally {
    for (const key of envKeys) {
      const v = saved.get(key);
      if (v === undefined) Deno.env.delete(key); else Deno.env.set(key, v);
    }
  }
}

function resetAdmin() {
  resetOnnxConfig();
}

Deno.test("onnx defaults: enabled, not only, small first model, q8", () => {
  withEnv({}, () => {
    const s = onnxEnvSettings();
    assertEquals(s.enabled, true);
    assertEquals(s.only, false);
    assertEquals(s.model, ONNX_DEFAULT_MODEL);
    assertEquals(s.dtype, "q8");
    assert(onnxFallbackEnabled());
    assertEquals(onnxLocalOnly(), false);
  });
});

Deno.test("onnx env parse: flags, clamps and catalog sanity", () => {
  withEnv({ KONO_ONNX_ONLY: "1", KONO_ONNX_MAX_NEW_TOKENS: "99999", KONO_ONNX_DTYPE: "nonsense", KONO_ONNX_TEMPERATURE: "-4" }, () => {
    const s = onnxEnvSettings();
    assertEquals(s.only, true);
    assertEquals(s.maxNewTokens, 2048); // clamped to the documented max
    assertEquals(s.dtype, "q8"); // unknown dtypes fall back to q8
    assertEquals(s.temperature, 0); // clamped to the documented min
  });
  const ids = ONNX_MODEL_CATALOG.map((m) => m.id);
  assert(new Set(ids).size === ids.length, "catalog ids are unique");
  for (const id of ids) assert(/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(id), `catalog id looks like an HF repo: ${id}`);
});

Deno.test("onnx admin overrides: validate, apply, restore", () => {
  resetAdmin();
  try {
    const view = onnxConfigView();
    const rev = view.revision;
    // invalid model rejected, nothing applied
    assertThrows(() => updateOnnxConfig({ revision: rev, values: { model: "not a repo id" } }), Error, "model");
    assertThrows(() => updateOnnxConfig({ revision: rev, values: { dtype: "int4?" } }), Error, "dtype");
    assertThrows(() => updateOnnxConfig({ revision: rev, values: { maxNewTokens: 4 } }), Error, "maxNewTokens");
    assertThrows(() => updateOnnxConfig({ revision: rev, values: { seed: "abc" } }), Error, "seed");
    assertThrows(() => updateOnnxConfig({ revision: rev, values: { seed: Number.NaN } }), Error, "seed");
    // revision mismatch rejected
    assertThrows(() => updateOnnxConfig({ revision: "stale", values: { only: true } }), Error, "reload");
    // valid transaction applies and bumps revision
    const applied = updateOnnxConfig({ revision: rev, values: { only: true, model: "onnx-community/Qwen2.5-0.5B-Instruct" } });
    assertEquals(applied.settings.only, true);
    assertEquals(applied.settings.enabled, true, "only implies enabled");
    assertEquals(applied.settings.model, "onnx-community/Qwen2.5-0.5B-Instruct");
    assertEquals(applied.sources.only, "runtime");
    assert(onnxLocalOnly());
    assert(onnxFallbackEnabled());
    // stale revision after apply is rejected
    assertThrows(() => updateOnnxConfig({ revision: rev, values: { only: false } }), Error, "reload");
    // restore returns to deployment values
    const restored = resetOnnxConfig();
    assertEquals(restored.settings.only, false);
    assertEquals(restored.settings.model, ONNX_DEFAULT_MODEL);
    assertEquals(onnxLocalOnly(), false);
    // dtype enum stays within the advertised set
    for (const d of ONNX_DTYPES) assertEquals(typeof d, "string");
  } finally {
    resetAdmin();
  }
});

Deno.test("flattenTranscript keeps system (bounded), newest turns win, tools fold into user text", () => {
  const sys = { role: "system", content: "S".repeat(5000) };
  const old1 = { role: "user", content: "OLD-QUESTION-1 " + "x".repeat(700) };
  const a1 = { role: "assistant", content: "OLD-ANSWER-1 " + "y".repeat(300) };
  const a2 = { role: "tool", name: "web_search", content: "T".repeat(300) };
  const recent = { role: "user", content: "RECENT-QUESTION-2" };
  const flat = flattenTranscript([sys, old1, a1, a2, recent], 1200);
  assert(flat.truncated);
  assert(flat.chars <= 1200 + 64, `budget honored (${flat.chars})`);
  assertEquals(flat.messages[0].role, "system");
  assert(flat.messages[0].content.length <= 400, "system capped at a third of the budget");
  assert(flat.messages.some((m) => m.content.includes("RECENT-QUESTION-2")), "newest user turn survives");
  assert(!flat.messages.some((m) => m.content.includes("OLD-QUESTION-1")), "oldest turns dropped first");
  const roles = flat.messages.map((m) => m.role);
  assert(roles.every((r) => ["system", "user", "assistant"].includes(r)), "tool/function roles fold to user");
  assert(flat.messages.some((m) => m.content.includes("Tool result (web_search):")), "tool role folded into user with provenance");
  const flat2 = flattenTranscript([{ role: "user", content: [{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: "data:x" } }] }], 8000);
  assert(flat2.messages[0].content.includes("hello") && flat2.messages[0].content.includes("[image omitted]"), "multimodal parts flatten to text");
  assertEquals(flattenTranscript([], 8000).messages[0].content, "Hello.");
});

const baseOpts: FallbackOpts = {
  id: "chatcmpl-test",
  created: 1730000000,
  requestedModel: "free:auto",
  attempts: 7,
  endpoints: 42,
  lastErr: "PROVIDERS_EXHAUSTED",
  traceId: "trace-test",
  stream: true,
  providerAttempts: [
    { providerId: "p1", tupleId: "tuple-1", modelId: "m1", kind: "rate_limit", status: 429, tested_at: "2026-12-22T00:00:00.000Z", detail: "429" },
  ],
};

Deno.test("onnxGenerate: chat-template output, completion-style output, empty rejection", async () => {
  // chat-template shape: array of messages ending with the assistant reply
  __setOnnxGeneratorForTests(async (messages, opts) => {
    assertEquals(opts.max_new_tokens, onnxEffectiveSettings().maxNewTokens);
    assertEquals(messages[messages.length - 1].role, "user");
    return [{ generated_text: [...(messages as { role: string; content: string }[]), { role: "assistant", content: "local answer" }] }];
  });
  let reply = await onnxGenerate([{ role: "user", content: "hi" }]);
  assertEquals(reply.text, "local answer");
  assertEquals(reply.model, onnxEffectiveSettings().model);

  // completion-style shape: string that includes the prompt; the prompt is stripped
  const promptPad = "x".repeat(2 + 16); // promptChars = sum(content + 16) for one "hi" message
  __setOnnxGeneratorForTests(async () => [{ generated_text: promptPad + "completion text" }]);
  reply = await onnxGenerate([{ role: "user", content: "hi" }]);
  assertEquals(reply.text, "completion text");

  // empty completions are reported, never served as an empty answer
  __setOnnxGeneratorForTests(async () => [{ generated_text: [{ role: "assistant", content: "   " }] }]);
  let threw = false;
  try { await onnxGenerate([{ role: "user", content: "hi" }]); } catch { threw = true; }
  assert(threw, "empty local completion must throw");

  // runtime failure propagates (callers fall back to the degraded response)
  __setOnnxGeneratorForTests(async () => { throw new Error("download failed"); });
  threw = false;
  try { await onnxGenerate([{ role: "user", content: "hi" }]); } catch { threw = true; }
  assert(threw);
  __setOnnxGeneratorForTests(undefined);
});

Deno.test("onnx fallback SSE mirrors the chunk contract with local provenance", () => {
  const sse = onnxSse(baseOpts, {
    text: "the local model answered",
    model: "onnx-community/SmolLM2-135M-Instruct",
    dtype: "q8",
    ms: 42,
    chars: 25,
    truncatedInput: false,
  });
  const frames = sse.trim().split("\n\n");
  assert(frames.at(-1) === "data: [DONE]");
  const chunks = frames.slice(0, -1).map((f) => JSON.parse(f.slice(6)));
  assertEquals(chunks.length, 3);
  assertEquals(chunks[1].choices[0].delta.content, "the local model answered");
  assertEquals(chunks[0].provider, "kono-onnx");
  for (const chunk of chunks) {
    assertEquals(chunk.kono.local_fallback, true);
    assertEquals(chunk.kono.fallback_provider, "kono-onnx");
    assertEquals(chunk.kono.degraded, false);
    assertEquals(chunk.kono.reason, "all_upstreams_failed");
    assertEquals(chunk.kono.requested_model, "free:auto");
    assertEquals(chunk.kono.attempts, 7);
    assertEquals(chunk.kono.endpoints_available, 42);
    assertEquals(chunk.kono.trace_id, "trace-test");
    assertEquals(chunk.kono.providers_tried, ["p1"]);
  }
  assertEquals(chunks[2].choices[0].finish_reason, "stop");

  const meta = onnxFallbackMeta(baseOpts, {
    model: "m", dtype: "q8", ms: 1, chars: 1, truncatedInput: true,
  });
  assertEquals(meta.onnx.input_truncated, true);
  assertEquals(meta.local_fallback, true);
});

Deno.test("admin route /v1/admin/onnx: disabled without a secret, gated, then round trip with revision lock", async () => {
  const { Hono } = await import("hono");
  const { registerOnnxRoutes } = await import("../routes/onnx.ts");
  const original = Deno.env.get("ADMIN_SECRET");
  const app = new Hono();
  registerOnnxRoutes(app);
  try {
    Deno.env.delete("ADMIN_SECRET");
    assertEquals((await app.request("/v1/admin/onnx")).status, 403);

    Deno.env.set("ADMIN_SECRET", "test-admin");
    assertEquals((await app.request("/v1/admin/onnx")).status, 401);

    const got = await app.request("/v1/admin/onnx", { headers: { "x-admin-secret": "test-admin" } });
    assertEquals(got.status, 200);
    assertEquals(got.headers.get("cache-control"), "no-store");
    const view = await got.json();
    assertEquals(view.scope, "process");
    assertEquals(view.persistent, false);
    assertEquals(Array.isArray(view.catalog), true);
    assert(view.catalog.length >= 5, "a variety of models is offered");
    assertEquals(view.runtime.model_loaded, false);

    // PUT requires JSON content type
    const noJson = await app.request("/v1/admin/onnx", { method: "PUT", headers: { "x-admin-secret": "test-admin" }, body: "only=true" });
    assertEquals(noJson.status, 415);

    // invalid values → 400, nothing applied
    const bad = await app.request("/v1/admin/onnx", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-admin-secret": "test-admin" },
      body: JSON.stringify({ revision: view.revision, values: { dtype: "int4?" } }),
    });
    assertEquals(bad.status, 400);

    // apply only + a catalog model
    const applied = await app.request("/v1/admin/onnx", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-admin-secret": "test-admin" },
      body: JSON.stringify({ revision: view.revision, values: { only: true, model: "onnx-community/Qwen2.5-0.5B-Instruct" } }),
    });
    assertEquals(applied.status, 200);
    const appliedView = await applied.json();
    assertEquals(appliedView.settings.only, true);
    assertEquals(appliedView.settings.enabled, true, "only implies enabled");
    assertEquals(appliedView.sources.only, "runtime");
    assertEquals(appliedView.settings.model, "onnx-community/Qwen2.5-0.5B-Instruct");

    // stale revision → 409 conflict
    const stale = await app.request("/v1/admin/onnx", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-admin-secret": "test-admin" },
      body: JSON.stringify({ revision: view.revision, values: { only: false } }),
    });
    assertEquals(stale.status, 409);

    // DELETE restores deployment values
    const restored = await app.request("/v1/admin/onnx", { method: "DELETE", headers: { "x-admin-secret": "test-admin" } });
    assertEquals(restored.status, 200);
    const restoredView = await restored.json();
    assertEquals(restoredView.settings.only, false);
    assertEquals(restoredView.sources.only, "default");
  } finally {
    resetOnnxConfig();
    if (original === undefined) Deno.env.delete("ADMIN_SECRET");
    else Deno.env.set("ADMIN_SECRET", original);
  }
});
