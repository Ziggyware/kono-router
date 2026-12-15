// Model choices shared by chat and generation settings.
let catalog = [];
// /v1/models emits one row per routable tuple, so a slug repeats once per
// endpoint and provider-qualified ids sit beside bare leaf names. Group and
// dedupe once here; every model datalist on the page renders this shape.
const LANE_IDS = KONO_CONFIG.models.lanes;
const LANE_GROUP = "lanes", IMAGE_GROUP = "image";
// A slug can be qualified by a provider and a subprovider, and pinned to a
// routing modifier: "provider/subprovider/model:modifier". Its model name is the
// last "/" segment minus that modifier, so every variant of one model collapses
// into a single group entry. Virtual lane ids are names, not slugs — their colon
// ("free:smart") is not a modifier, so they are left intact.
const leafModelName = (id) => {
  const raw = String(id);
  if (LANE_IDS.includes(raw.toLowerCase())) return raw;
  const leaf = raw.split("/").filter(Boolean).pop() || raw;
  return leaf.split(":")[0] || leaf;
};
// Best routable id for one model name: provider-qualified beats bare, and an
// unmodified id beats one pinned to a routing modifier.
const routePreference = (id) => (id.includes("/") ? 2 : 0) + (id.includes(":") ? 0 : 1);
// registry providers are owned_by "services_json_<endpoint>": same vendor, one group.
const cleanVendor = (v) => String(v ?? "").trim().toLowerCase().replace(/^services_json_/, "").replace(/[_\s]+/g, " ").trim() || "other";
const modelVendor = (m) => {
  const id = String(m?.id ?? "");
  if (/^free:/i.test(id)) return LANE_GROUP;
  if (/^kono-image/i.test(id)) return IMAGE_GROUP;
  const slash = id.indexOf("/");
  return cleanVendor(slash > 0 ? id.slice(0, slash) : m?.owned_by);
};
// Capability words from real /v1/models flags (settings browser + picker).
const caps = (m) => [m?.supports_reasoning && "reasoning", m?.supports_vision && "vision", m?.is_coding_specialist && "coding", Number(m?.tool_competence) > 0 && "tools"].filter(Boolean).join(" ");
// Real per-tuple evidence aggregated across endpoints serving one model:
// best quality/speed/reliability wins, context is the max advertised.
const modelMeta = (m) => ({
  iq: Number(m?.iq_effective) || 0, smart: Number(m?.smart_score) || 0,
  context: Number(m?.context_window) || 0, ttft: Number(m?.ewma_ttft_ms) || 0,
  tps: Number(m?.ewma_tps) || 0, reliability: Number(m?.reliability) || 0,
  tools: Number(m?.tool_competence) || 0, endpoints: 1, keyAccess: Boolean(m?.key_access),
  reasoning: Boolean(m?.supports_reasoning), vision: Boolean(m?.supports_vision), coding: Boolean(m?.is_coding_specialist),
});
const mergeMeta = (a, b) => ({
  iq: Math.max(a.iq, b.iq), smart: Math.max(a.smart, b.smart), context: Math.max(a.context, b.context),
  ttft: a.ttft && b.ttft ? Math.min(a.ttft, b.ttft) : a.ttft || b.ttft, tps: Math.max(a.tps, b.tps),
  reliability: Math.max(a.reliability, b.reliability), tools: Math.max(a.tools, b.tools),
  keyAccess: Boolean(a.keyAccess || b.keyAccess),
  endpoints: a.endpoints + b.endpoints, reasoning: a.reasoning || b.reasoning,
  vision: a.vision || b.vision, coding: a.coding || b.coding,
});
// Weighted sort score 0..1 per axis from real data; unknown axes score 0
// and are excluded from the denominator so lanes are not buried.
const MODEL_WEIGHT_PRESETS = {
  balanced: { quality: 3, speed: 2, context: 1, reliability: 2 },
  quality: { quality: 5, speed: 0, context: 1, reliability: 1 },
  speed: { quality: 1, speed: 5, context: 0, reliability: 1 },
  context: { quality: 1, speed: 0, context: 5, reliability: 1 },
  reliability: { quality: 1, speed: 1, context: 0, reliability: 5 },
  coding: { quality: 3, speed: 1, context: 2, reliability: 2, coding: 4 },
};
function modelScore(meta, weights) {
  if (!meta) return 0;
  const axis = {
    quality: meta.iq ? Math.min(1, Math.max(0, (meta.iq - 0.4) / 0.6)) : null,
    speed: meta.ttft || meta.tps ? Math.min(1, (meta.ttft ? 1500 / (1500 + meta.ttft) : 0.5) * 0.6 + Math.min(1, meta.tps / 80) * 0.4) : null,
    context: meta.context ? Math.min(1, Math.log2(meta.context / 8192) / 6) : null,
    reliability: meta.reliability || null,
    coding: meta.coding ? 1 : meta.iq ? 0.35 : null,
  };
  let sum = 0, total = 0;
  for (const [k, w] of Object.entries(weights ?? {})) {
    if (!w || axis[k] == null) continue;
    sum += axis[k] * w; total += w;
  }
  return total ? sum / total : 0;
}
function groupedModels(models) {
  const groups = new Map();
  for (const raw of models ?? []) {
    const m = typeof raw === "string" ? { id: raw } : raw ?? {};
    const id = String(m.id ?? "").trim();
    if (!id) continue;
    const vendor = modelVendor(m), key = leafModelName(id).toLowerCase();
    if (!groups.has(vendor)) groups.set(vendor, new Map());
    const bucket = groups.get(vendor), seen = bucket.get(key);
    if (!seen) bucket.set(key, { id, name: leafModelName(id), meta: modelMeta(m) });
    else {
      // Paid/key-access endpoint wins the routable id; then a
      // provider-qualified slug routes more precisely than a bare leaf.
      const keyWin = Boolean(m.key_access) && !seen.meta.keyAccess;
      if (keyWin || routePreference(id) > routePreference(seen.id)) seen.id = id;
      seen.meta = mergeMeta(seen.meta, modelMeta(m));
    }
  }
  const lead = [LANE_GROUP, IMAGE_GROUP];
  const rank = (v) => { const i = lead.indexOf(v); return i < 0 ? lead.length : i; };
  const order = (vendor) => (a, b) => vendor === LANE_GROUP
    ? (LANE_IDS.indexOf(a.id) + 1 || LANE_IDS.length + 1) - (LANE_IDS.indexOf(b.id) + 1 || LANE_IDS.length + 1)
    : a.name.localeCompare(b.name);
  // One option per routable id: an id offered by several providers is a single
  // choice, since the router races all of its tuples anyway.
  const emitted = new Set();
  return [...groups].map(([vendor, bucket]) => ({ vendor, items: [...bucket.values()].sort(order(vendor)) }))
    .sort((a, b) => rank(a.vendor) - rank(b.vendor) || a.vendor.localeCompare(b.vendor))
    .map((g) => ({ vendor: g.vendor, items: g.items.filter((it) => !emitted.has(it.id) && Boolean(emitted.add(it.id))) }))
    .filter((g) => g.items.length);
}
function renderModelList(models) {
  const list = $("#modellist");
  if (!list) return;
  list.innerHTML = groupedModels([...LANE_IDS.map((id) => ({ id })), ...(models ?? [])]).map(({ vendor, items }) => items.map(({ id, name }) =>
    `<option value="${esc(id)}" label="${esc(vendor === LANE_GROUP || vendor === IMAGE_GROUP ? id : `${vendor} · ${name}`)}"></option>`).join("")).join("");
  globalThis.refreshCmodelMenu?.();
}
