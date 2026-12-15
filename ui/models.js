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
function groupedModels(models) {
  const groups = new Map();
  for (const raw of models ?? []) {
    const m = typeof raw === "string" ? { id: raw } : raw ?? {};
    const id = String(m.id ?? "").trim();
    if (!id) continue;
    const vendor = modelVendor(m), key = leafModelName(id).toLowerCase();
    if (!groups.has(vendor)) groups.set(vendor, new Map());
    const bucket = groups.get(vendor), seen = bucket.get(key);
    // A provider-qualified slug routes more precisely than a bare leaf name.
    if (!seen || routePreference(id) > routePreference(seen.id)) bucket.set(key, { id, name: leafModelName(id) });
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
