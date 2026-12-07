/** Exercise the same budget helpers used by the workspace, not a copy. */
import { readUiBundle } from "./ui_src.ts";
const page = await readUiBundle("ui/catalog.js");
const configSource = await readUiBundle("ui/config.js");
const KONO_CONFIG = new Function(`${configSource}; return KONO_CONFIG;`)() as {
  generation: { automaticBudgetCap: number };
};
const start = page.indexOf("function modelContext(");
const end = page.indexOf("function chatTokenBudget(", start);
if (start < 0 || end < 0) throw new Error("UI budget helpers not found");
const helpers = new Function(
  "wire",
  "textOf",
  "KONO_CONFIG",
  `${
    page.slice(start, end)
  }; return { modelContext, estimatePromptTokens, automaticBudget };`,
)(
  (m: unknown) => m,
  (content: unknown) => typeof content === "string" ? content : "",
  KONO_CONFIG,
) as {
  modelContext: (models: unknown[], id: string) => number | null;
  estimatePromptTokens: (
    messages: unknown[],
    system: string,
    tools?: string,
  ) => number;
  automaticBudget: (
    context: number | null,
    input: number,
    cap?: number,
  ) => number | undefined;
};
const assert = (v: unknown, message: string) => {
  if (!v) throw new Error(message);
};

Deno.test("model budgets use the smallest exact context and never invent one", () => {
  const rows = [{ id: "model", context_window: 128000 }, {
    id: "model",
    context_window: 8192,
  }, { id: "other", context_window: 512 }];
  assert(
    helpers.modelContext(rows, "model") === 8192,
    "smallest tuple context",
  );
  assert(
    helpers.modelContext(rows, "free:auto") === null,
    "unknown lane context",
  );
  assert(
    helpers.automaticBudget(null, 100) === undefined,
    "unknown leaves provider default",
  );
  assert(
    helpers.automaticBudget(8192, 7000) === 680,
    "reserve room for input and safety margin",
  );
  assert(
    helpers.automaticBudget(128000, 100) ===
      KONO_CONFIG.generation.automaticBudgetCap,
    "default automatic output cap comes from shared configuration",
  );
  assert(
    helpers.automaticBudget(128000, 100, 8192) === 8192,
    "configured automatic cap is respected",
  );
  assert(
    helpers.automaticBudget(8192, 9000) === 1,
    "output stays positive if input is too long",
  );
});
Deno.test("token estimate accounts for conversation and tool schema", () => {
  const baseline = helpers.estimatePromptTokens([], "");
  assert(
    helpers.estimatePromptTokens([{ role: "user", content: "hello" }], "") >
      baseline,
    "message cost",
  );
  assert(
    helpers.estimatePromptTokens([], "", "schema text") > baseline,
    "tool cost",
  );
});
Deno.test("settings exposes generation defaults and grouped, navigable preferences", async () => {
  const html = await Deno.readTextFile(
    new URL("../index.html", import.meta.url),
  );
  const chat = await readUiBundle("ui/chat.js");
  const ui2 = await readUiBundle("ui/ui2.js");
  for (
    const [id, label] of [
      ["settings-appearance", "Appearance"],
      ["settings-generation", "Generation"],
      ["settings-connection", "Connection"],
      ["settings-data", "Data"],
      ["settings-about", "About"],
    ]
  ) {
    assert(
      html.includes(`data-settings-target="${id}"`) &&
        html.includes(`id="${id}"`) && html.includes(label),
      `settings navigation is missing ${label}`,
    );
  }
  assert(
    html.includes('id="pbudget-cap"') && html.includes('id="p-reset-defaults"'),
    "the automatic token budget and reset affordance must be configurable",
  );
  assert(
    chat.includes('"pbudget-cap"') &&
      chat.includes("KONO_CONFIG.chatParams[id]"),
    "chat settings are initialized and persisted from the shared defaults",
  );
  assert(
    ui2.includes(
      'target?.scrollIntoView({ behavior: REDUCED ? "auto" : "smooth", block: "start" })',
    ),
    "section navigation scrolls to the selected settings group",
  );
});
Deno.test("mobile chat opens without persisted desktop parameters or an invisible blur", async () => {
  const chatJs = await readUiBundle("ui/chat.js");
  const css = await Deno.readTextFile(
    new URL("../ui/dashboard.css", import.meta.url),
  );
  assert(
    chatJs.includes('if (innerWidth <= 860 || store.get("side") === false)'),
    "mobile parameters must start closed",
  );
  assert(
    css.includes(
      "#scrim:not(.open) { visibility: hidden; backdrop-filter: none;",
    ),
    "closed scrim must not blur",
  );
});

Deno.test("RAG tool seeds and interactive examples use the default collection", async () => {
  const seeds = await readUiBundle("ui/tools.js");
  const examples = await readUiBundle("ui/tools-examples.js");
  const source = `${seeds}\n${examples}`;
  const indexAt = seeds.indexOf("rag_index:");
  const searchAt = seeds.indexOf("rag_search:", indexAt);
  const collectionsAt = seeds.indexOf("rag_collections:", searchAt);
  assert(
    indexAt >= 0 && searchAt > indexAt &&
      seeds.slice(indexAt, searchAt).includes('collection: "default"'),
    "seeded indexing targets default",
  );
  assert(
    searchAt >= 0 && collectionsAt > searchAt &&
      seeds.slice(searchAt, collectionsAt).includes('collection: "default"'),
    "seeded search targets default",
  );
  assert(
    source.includes('collection: "default"'),
    "interactive RAG examples name default",
  );
  assert(
    !/collection:\s*["']docs["']/.test(source),
    "no RAG example is pinned to the obsolete docs collection",
  );
});

Deno.test("generation settings expose and assemble common sampling controls", async () => {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const chat = await readUiBundle("ui/chat.js");
  const render = await readUiBundle("ui/chat-render.js");
  const complete = await readUiBundle("ui/chat-complete.js");
  const media = await readUiBundle("ui/media.js");
  const architect = await readUiBundle("ui/architect.js");
  const studio = await readUiBundle("ui/studio.js");
  for (const id of ["prepetition-penalty", "pfrequency-penalty", "ppresence-penalty", "ptop-k", "ptop-a", "pmin-p", "pseed", "pstop", "pformat", "plogit-bias", "pparallel-tools", "ptool-choice", "preasoning", "p-architect-rounds", "p-builder-max-tokens", "msteps", "mcfg", "msampler", "mseed"]) {
    assert(html.includes(`id="${id}"`), `missing settings control ${id}`);
  }
  for (const field of ["repetition_penalty", "frequency_penalty", "presence_penalty", "top_k", "top_a", "min_p", "seed", "stop", "logit_bias", "response_format", "parallel_tool_calls", "tool_choice", "reasoning"]) {
    assert(render.includes(field), `sampling field ${field} is not assembled`);
  }
  assert(chat.includes('"prepetition-penalty"') && chat.includes('"p-builder-max-tokens"') && chat.includes('"ptool-choice"') && chat.includes('"preasoning"'), "new chat settings are persisted and restored");
  assert(complete.includes("...settings.sampling") && complete.includes("body.max_tokens = settings.builderTokens"), "chat and Builder requests forward stored generation settings");
  assert(html.includes('id="pmax" type="number" min="1" max="32768"') && complete.includes("Number(max) > 32768") && studio.includes("Number(pmax) > 32768"), "manual output-token limits match the API bound before dispatch");
  assert(media.includes("sampler_name: settings.samplerName") && media.includes("settings.seed"), "media controls reach the image API");
  assert(architect.includes("settings.maxRounds") && architect.includes("settings.temperature") && architect.includes("max_tokens: settings.maxTokens"), "Architect controls replace the fixed loop and forward its token limit");
});

Deno.test("UI wire helpers reject HTML responses and raw HTTP headers without false positives", async () => {
  const core = await readUiBundle("ui/core.js");
  const s = core.indexOf("function isHtmlResponse(");
  const e = core.indexOf("// One SSE block =", s);
  assert(s > 0 && e > s, "wire helpers not found in ui/core.js");
  const wire = new Function(
    `${
      core.slice(s, e)
    }; return { isHtmlResponse, hasRawHttpHeaders, cleanErrorText };`,
  )() as {
    isHtmlResponse: (
      res: { headers: { get: (k: string) => string | null } },
    ) => boolean;
    hasRawHttpHeaders: (t: string) => boolean;
    cleanErrorText: (m: unknown) => string;
  };
  const hdr = (ct: string) => ({ headers: { get: () => ct } });
  assert(
    wire.isHtmlResponse(hdr("text/html; charset=utf-8")),
    "text/html detected",
  );
  assert(wire.isHtmlResponse(hdr("application/xhtml+xml")), "xhtml detected");
  assert(
    !wire.isHtmlResponse(hdr("text/event-stream")) &&
      !wire.isHtmlResponse(hdr("application/json")),
    "API types allowed",
  );
  assert(
    wire.hasRawHttpHeaders(
      "HTTP/1.1 200 OK\r\nServer: nginx\r\nContent-Type: text/html\r\n\r\n<html>",
    ),
    "status + headers",
  );
  assert(wire.hasRawHttpHeaders("HTTP/2 502\n\n"), "status + blank line");
  assert(
    !wire.hasRawHttpHeaders("HTTP/1.1 200 OK means success."),
    "prose allowed",
  );
  assert(
    !wire.hasRawHttpHeaders("```http\nHTTP/1.1 200 OK\nServer: x\n```"),
    "leading fence allowed",
  );
  const cleaned = wire.cleanErrorText(
    "HTTP/1.1 502 Bad Gateway\nServer: nginx\nContent-Type: text/html\n\n<html><body>upstream broke</body></html>",
  );
  assert(
    !/<[a-z!/]/i.test(cleaned) && !cleaned.includes("Content-Type:") &&
      cleaned.includes("upstream broke"),
    `cleaned: ${cleaned}`,
  );
});

Deno.test("UI markdown escapes unfenced HTML and chat keeps degraded/wire bodies out of history", async () => {
  const core = await readUiBundle("ui/core.js");
  const chat = await readUiBundle("ui/chat.js");
  assert(
    core.includes("m.marked.use({ renderer: { html: (token) => esc("),
    "marked must escape raw HTML tokens",
  );
  assert(
    core.includes('FORBID_TAGS: ["style", "title", "head", "meta"'),
    "DOMPurify must forbid document/style/form chrome",
  );
  assert(
    (chat.match(
      /m\.content = ""; m\.reasoning_content = ""; delete m\.tool_calls;/g,
    ) ?? []).length >= 2,
    "both stream and JSON raw-header paths must clear accumulated content before painting the error",
  );
  assert(
    chat.includes("if (conv.messages[i] === m) conv.messages.splice(i, 1);"),
    "degraded placeholder must be removed from history",
  );
  assert(
    chat.includes(
      'if (d.kono?.degraded === true) throw new Error("all endpoints failed (degraded)");',
    ),
    "parallel answers must reject degraded notices",
  );
  const wStart = chat.indexOf("const isRouterStatusMsg =");
  const wEnd = chat.indexOf("// ---- rendering ----", wStart);
  const { wireHistory } = new Function(
    "wire",
    "textOf",
    `${chat.slice(wStart, wEnd)}; return { wireHistory };`,
  )(
    (m: Record<string, unknown>) => ({ role: m.role, content: m.content }),
    (c: unknown) => String(c ?? ""),
  ) as {
    wireHistory: (
      list: Array<Record<string, unknown>>,
    ) => Array<Record<string, unknown>>;
  };
  const history = wireHistory([
    { role: "user", content: "first" },
    {
      role: "assistant",
      content:
        "[kono-router] No upstream model endpoint returned a valid completion for this request.",
    },
    { role: "assistant", content: "real answer" },
    { role: "user", content: "second" },
  ]);
  assert(
    history.length === 3 &&
      history.every((m) =>
        !String(m.content).includes("No upstream model endpoint")
      ),
    "legacy degraded notices must not be replayed to models",
  );
});
