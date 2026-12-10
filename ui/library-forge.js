// ---- forge a tool (Tools view) ----------------------------------------------
$("#fg-go").onclick = async () => {
  const stat = $("#fg-stat");
  const fail = (msg) => { stat.textContent = msg; stat.style.color = "var(--bad, #e5484d)"; };
  const name = $("#fg-name").value.trim();
  const description = $("#fg-desc").value.trim();
  const code = $("#fg-code").value;
  let parameters;
  try { parameters = JSON.parse($("#fg-params").value || "{}"); }
  catch (e) { fail("parameters: " + e.message); return; }
  if (!name || !description || !code.trim()) { fail("name, description and code are all required"); return; }
  stat.textContent = "forging…";
  stat.style.color = "";
  try {
    const j = await req("/v1/tools/forge", { method: "POST", admin: true, body: { name, description, parameters, code } });
    stat.textContent = "forged: " + j.forged + " — live in the registry now";
    stat.style.color = "var(--ok)";
    loadTools();
  } catch (e) { fail("forge failed: " + e.message); }
};

// ---- forge parameters: web controls <-> JSON, two-way sync ------------------
// The controls edit a friendly subset (name / type / description / required /
// default). Sync is conservative: regenerating JSON starts from the parsed
// current schema and keeps keys the controls do not model (enum, minimum,
// nested items...). If the JSON grows a shape the rows cannot represent at
// all, the controls pause instead of overwriting it.
const FORGE_EXAMPLES = {
  name: "word_count",
  desc: "Count the words and characters in a text.",
  params: `{
  "type": "object",
  "properties": {
    "text": { "type": "string", "description": "The text to process" }
  },
  "required": ["text"]
}`,
  code: `// args is validated against the parameters schema before this runs.
const t = String(args.text ?? "");
return { words: t.split(/\\s+/).filter(Boolean).length, chars: t.length };`,
};
const FGP_TYPES = ["string", "integer", "number", "boolean", "array", "object"];
let fgpMode = "controls";
const fgpEl = $("#fg-params");

function fgpParse() { try { return JSON.parse(fgpEl.value || "{}"); } catch { return null; } }

function fgpCompatible(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) return false;
  if (s.type !== undefined && s.type !== "object") return false;
  const props = s.properties ?? {};
  if (!props || typeof props !== "object" || Array.isArray(props)) return false;
  return Object.values(props).every((p) => p && typeof p === "object" && !Array.isArray(p) && (p.type === undefined || FGP_TYPES.includes(p.type)));
}

function fgpDefaultText(v, type) {
  if (v === undefined) return "";
  return (type === "array" || type === "object" || typeof v === "object") ? JSON.stringify(v) : String(v);
}

function fgpRowHTML(name, p, required) {
  const type = FGP_TYPES.includes(p?.type) ? p.type : "string";
  return `<div class="fgp-row">
    <input class="tool-form-in fgp-name" placeholder="argument name" spellcheck="false" value="${esc(name)}" aria-label="Argument name">
    <select class="tool-form-in fgp-type" aria-label="Argument type">${FGP_TYPES.map((t) => `<option ${t === type ? "selected" : ""}>${t}</option>`).join("")}</select>
    <input class="tool-form-in fgp-desc" placeholder="description for the model" spellcheck="false" value="${esc(p?.description ?? "")}" aria-label="Argument description">
    <label class="fgp-req-wrap" title="Required argument"><input type="checkbox" class="fgp-req" ${required ? "checked" : ""}> req</label>
    <input class="tool-form-in fgp-def" placeholder="default (optional)" spellcheck="false" value="${esc(fgpDefaultText(p?.default, type))}" aria-label="Argument default value">
    <button class="btn q fgp-del" type="button" aria-label="Remove argument">✕</button>
  </div>`;
}

function fgpRenderRows(schema) {
  const props = schema?.properties ?? {};
  const req = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const names = Object.keys(props);
  $("#fgp-rows").innerHTML = (names.length ? names : [""]).map((n) => fgpRowHTML(n, props[n] ?? {}, req.has(n))).join("");
}

function fgpCoerceDefault(raw, type) {
  const t = raw.trim();
  if (type === "integer" || type === "number") { const n = Number(t); return Number.isFinite(n) ? n : undefined; }
  if (type === "boolean") return t === "true" ? true : t === "false" ? false : undefined;
  if (type === "array" || type === "object") { try { return JSON.parse(t); } catch { return undefined; } }
  return t;
}

function fgpCollect() {
  if (fgpMode !== "controls") return;
  const prev = fgpParse() ?? {};
  const prevProps = (prev.properties && typeof prev.properties === "object" && !Array.isArray(prev.properties)) ? prev.properties : {};
  const props = {}, required = [];
  for (const row of $$("#fgp-rows .fgp-row")) {
    const name = row.querySelector(".fgp-name").value.trim();
    if (!name) continue;
    const type = row.querySelector(".fgp-type").value;
    const p = { ...(prevProps[name] ?? {}), type };
    const desc = row.querySelector(".fgp-desc").value.trim();
    if (desc) p.description = desc; else delete p.description;
    const dv = fgpCoerceDefault(row.querySelector(".fgp-def").value, type);
    if (dv !== undefined) p.default = dv; else delete p.default;
    props[name] = p;
    if (row.querySelector(".fgp-req").checked) required.push(name);
  }
  const out = { ...prev, type: "object", properties: props };
  if (required.length) out.required = required; else delete out.required;
  fgpEl.value = JSON.stringify(out, null, 2);
}

function fgpSetMode(mode) {
  fgpMode = mode;
  const off = mode !== "controls";
  $("#fgp-fieldset").disabled = off;
  $("#fgp-use-controls").hidden = !off;
  $("#fgp-note").textContent = off
    ? "This schema uses features the controls can't show — edit the JSON directly; nothing is overwritten."
    : "";
}

let fgpSyncT = 0;
fgpEl.addEventListener("input", () => {
  clearTimeout(fgpSyncT);
  fgpSyncT = setTimeout(() => {
    const s = fgpParse();
    if (s && fgpCompatible(s)) { if (fgpMode !== "controls") fgpSetMode("controls"); fgpRenderRows(s); }
    else if (s) fgpSetMode("advanced");
  }, (globalThis.konoTiming?.('timing_library_forge_1') ?? 350));
});
$("#fgp-rows").addEventListener("input", fgpCollect);
$("#fgp-rows").addEventListener("change", fgpCollect);
$("#fgp-rows").addEventListener("click", (e) => {
  const del = e.target.closest(".fgp-del");
  if (del) { del.closest(".fgp-row").remove(); fgpCollect(); }
});
$("#fgp-add").onclick = () => {
  $("#fgp-rows").insertAdjacentHTML("beforeend", fgpRowHTML("", {}, false));
  $("#fgp-rows .fgp-row:last-child .fgp-name")?.focus();
};
$("#fgp-use-controls").onclick = () => { fgpSetMode("controls"); fgpCollect(); };
fgpRenderRows(fgpParse());

// ---- forge field resets -------------------------------------------------------
$$(".fg-reset").forEach((b) => {
  b.onclick = () => {
    const which = b.dataset.fgReset;
    if (which === "name") $("#fg-name").value = FORGE_EXAMPLES.name;
    else if (which === "desc") $("#fg-desc").value = FORGE_EXAMPLES.desc;
    else if (which === "code") { $("#fg-code").value = FORGE_EXAMPLES.code; $("#fg-code").dispatchEvent(new Event("input", { bubbles: true })); }
    else if (which === "params") {
      fgpEl.value = FORGE_EXAMPLES.params;
      fgpSetMode("controls");
      fgpRenderRows(fgpParse());
      fgpEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    toast("example restored");
  };
});

// ---- boot the shell ----
$("#thm").onclick = cycleTheme;
matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => { if (themePref === "auto") paintTheme(); });
MQ_MOBILE.addEventListener("change", () => { refreshOverlays(); annotate(document); });
paintTheme();
applyStoredAppearance();
annotate(document);
refreshOverlays();
if (typeof ResizeObserver !== "undefined") new ResizeObserver(navFit).observe(navEl);
addEventListener("resize", navFit);

// =====================================================================
