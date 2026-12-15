import { readUiBundle } from "./ui_src.ts";
const models = await readUiBundle("ui/models.js");
const picker = await readUiBundle("ui/models-picker.js");
const polish = await Deno.readTextFile(new URL("../ui/polish.css", import.meta.url));
const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
const status = await Deno.readTextFile(new URL("../engine/mesh/status.ts", import.meta.url));
const config = await readUiBundle("ui/config.js");
const KONO_CONFIG = new Function(`${config}; return KONO_CONFIG;`)();
const start = models.indexOf("const LANE_IDS");
const end = models.indexOf("function renderModelList");
const src = models.slice(start, end);
const api = new Function("KONO_CONFIG", `${src}; return { groupedModels, modelScore, caps, MODEL_WEIGHT_PRESETS };`)(KONO_CONFIG);

Deno.test("model dropdown: metadata aggregates across endpoints", () => {
  const g = api.groupedModels([
    { id: "anthropic/claude-x", owned_by: "anthropic", iq_effective: 0.9, context_window: 200000, ewma_ttft_ms: 900, ewma_tps: 40, reliability: 0.8, supports_reasoning: true },
    { id: "anthropic/claude-x", owned_by: "openrouter", iq_effective: 0.85, context_window: 128000, ewma_ttft_ms: 500, ewma_tps: 70, reliability: 0.95, supports_vision: true },
  ]);
  const it = g[0].items[0];
  if (it.meta.endpoints !== 2 || it.meta.iq !== 0.9 || it.meta.ttft !== 500 || it.meta.tps !== 70 || it.meta.context !== 200000)
    throw new Error(JSON.stringify(it.meta));
  if (!it.meta.reasoning || !it.meta.vision) throw new Error("caps must OR across endpoints");
  if (api.caps({ supports_reasoning: true, is_coding_specialist: true }) !== "reasoning coding") throw new Error("caps()");
});

Deno.test("model dropdown: weighted sorting by real axes", () => {
  const fast = { iq: 0.6, ttft: 200, tps: 90, context: 32768, reliability: 0.9 };
  const smart = { iq: 0.98, ttft: 4000, tps: 20, context: 1000000, reliability: 0.9 };
  if (api.modelScore(fast, api.MODEL_WEIGHT_PRESETS.speed) <= api.modelScore(smart, api.MODEL_WEIGHT_PRESETS.speed))
    throw new Error("speed preset must rank fast first");
  if (api.modelScore(smart, api.MODEL_WEIGHT_PRESETS.quality) <= api.modelScore(fast, api.MODEL_WEIGHT_PRESETS.quality))
    throw new Error("quality preset must rank smart first");
  if (api.modelScore(smart, api.MODEL_WEIGHT_PRESETS.context) <= api.modelScore(fast, api.MODEL_WEIGHT_PRESETS.context))
    throw new Error("context preset must rank large context first");
  if (api.modelScore({}, api.MODEL_WEIGHT_PRESETS.balanced) !== 0) throw new Error("unknown meta scores 0");
});

Deno.test("model dropdown: menu aligned to combobox, values left, sort bar", () => {
  if (!html.includes('class="cmodel-field"')) throw new Error("combobox field wrapper missing");
  if (!picker.includes("alignCmodelMenu") || !picker.includes("cmodel-sort") || !picker.includes("data-cmodel-weight"))
    throw new Error("alignment/sort wiring missing");
  if (!polish.includes(".cmodel-field { position:relative") || !polish.includes("align-items:flex-start !important"))
    throw new Error("menu alignment / left-aligned values CSS missing");
  for (const f of ["smart_score", "reliability", "ewma_ttft_ms", "ewma_tps", "tool_competence"])
    if (!status.includes(f)) throw new Error(`/v1/models must expose ${f}`);
});

Deno.test("files bar: collapse-all-folders inline, no full row", () => {
  if (!polish.includes(".wsp-files-bar { flex-wrap:nowrap !important; }")) throw new Error("files bar must not wrap");
  if (!polish.includes(".wsp-files-bar .wsp-icon-btn { flex:none; }")) throw new Error("icon buttons must stay inline");
});
