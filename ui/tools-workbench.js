// Admin overrides for per-parameter default values on a tool:
// tool name -> { parameter: value }. Loaded from the router when a tool
// is inspected and written back through the Admin defaults editor.
let toolParamDefaults = {};

async function loadToolParamDefaults(name) {
  try {
    const d = await req(`/v1/tools/${encodeURIComponent(name)}/parameter-defaults`, {
      admin: true,
    });
    toolParamDefaults[name] = (d && d.defaults) ?? {};
  } catch {
    toolParamDefaults[name] = {};
  }
}

function renderActiveTool(t) {
  if (!t) return;
  activeTool = t;
  // Fresh argument JSON for the selected tool so a previously inspected
  // tool's values never leak into this tool's workbench (the bug where
  // changing a parameter did not change what got sent).
  $("#trname").value = t.name;
  $("#trargs").value = JSON.stringify(exampleArgs(t.name) ?? {}, null, 2);
  $("#wb-tool-name").textContent = t.name;
  const buildForm = () => { buildToolFormControls(t); if (t.admin) renderAdminDefaults(t); };
  if (t.admin) loadToolParamDefaults(t.name).then(buildForm); else buildForm();
  $("#wb-tool-kind").textContent = t.kind || "tool";
  $("#wb-tool-admin").hidden = !t.admin;
  $("#wb-tool-pure").hidden = !t.deterministic;
  $("#wb-tool-desc").textContent = t.description || "";
  
  const aliasesEl = $("#wb-tool-aliases");
  if (t.aliases?.length) {
    aliasesEl.hidden = false;
    aliasesEl.textContent = `Also answers to: ${t.aliases.join(", ")}`;
  } else {
    aliasesEl.hidden = true;
  }

  const s = toolSkills[t.name];
  $("#wb-skill-chips").innerHTML = [
    s ? `<span class="wb-kpi-chip">${s.calls} calls</span>` : '<span class="wb-kpi-chip">no calls yet</span>',
    s ? `<span class="wb-kpi-chip ${s.competence >= 0.8 ? "ok" : s.competence < 0.5 ? "no" : "warn"}">competence ${pct(s.competence)}</span>` : "",
    s?.p50_ms ? `<span class="wb-kpi-chip">p50 ${ms(s.p50_ms)}</span>` : "",
    s?.repair_rate !== undefined ? `<span class="wb-kpi-chip">repair ${pct(s.repair_rate)}</span>` : "",
  ].filter(Boolean).join("");

  // A registry reload re-creates tool objects; the selection is keyed by name.
  if (exTool !== t.name) exIdx = 0;
  exTool = t.name;
  renderExamples(t);

  // Schema code
  $("#wb-schema-code").innerHTML = `<code>${highlightCode(JSON.stringify(t.parameters ?? {}, null, 2), "json")}</code>`;

  $("#wb-btn-admin-defaults").style.display = t.admin ? "inline-block" : "none";
  $("#wb-btn-ai-editor").style.display = t.admin ? "inline-block" : "none";
}

// The examples card: one chip per curated example; the response pane shows
// this example's last live run, else the curated expected response.
function renderExamples(t) {
  const set = TOOL_EXAMPLE_SETS[t.name] ?? [{ title: TOOL_EXAMPLES[t.name]?.title ?? "Example", args: exampleArgs(t.name) }];
  exIdx = Math.min(exIdx, set.length - 1);
  $("#ex-chips").innerHTML = set.map((e, i) => `<button class="ex-chip" role="option" data-ex="${i}" aria-selected="${i === exIdx}">${esc(e.title)}</button>`).join("");
  $("#ex-req-code").innerHTML = `<code>${highlightCode(JSON.stringify(set[exIdx].args, null, 2), "json")}</code>`;
  const run = exRuns.get(t.name + "#" + exIdx);
  const curated = exIdx === 0 ? TOOL_EXAMPLES[t.name]?.response : undefined;
  $("#ex-res-hint").textContent = run ? "last run" : curated ? "expected" : "";
  $("#ex-res-code").innerHTML = run || curated ? `<code>${highlightCode(JSON.stringify(run ?? curated, null, 2), "json")}</code>` : `<code class="dim">run it to see the response</code>`;
}
function loadExample(i) {
  if (!activeTool) return;
  exIdx = i;
  $("#trargs").value = JSON.stringify(exampleArgs(activeTool.name), null, 2);
  buildToolFormControls(activeTool);
  renderExamples(activeTool);
}
$("#ex-chips").addEventListener("click", (e) => { const b = e.target.closest("[data-ex]"); if (b) loadExample(Number(b.dataset.ex)); });

function buildToolFormControls(t) {
  const container = $("#tool-form-controls");
  container.innerHTML = "";
  const props = t.parameters?.properties ?? {};
  const required = new Set(t.parameters?.required ?? []);

  // Parse current values
  let curVals = {};
  try {
    const raw = $("#trargs").value.trim();
    if (raw && raw !== "{}") curVals = JSON.parse(raw);
    else curVals = exampleArgs(t.name);
  } catch {
    curVals = exampleArgs(t.name);
  }
  for (const k of propKeys) {
    if (curVals[k] === undefined && defaults[k] !== undefined && !required.has(k)) {
      curVals[k] = defaults[k];
    }
  }

  const propKeys = Object.keys(props);
  // Admin default overrides seed optional fields the user hasn't touched.
  // An explicitly set argument always wins over an admin default.
  const defaults = toolParamDefaults[t.name] ?? {};

  // The JSON view's AI tab gets this tool's real context (name, purpose,
  // parameter list) so answers are about THIS tool, not tools in general.
  const trargsEl = $("#trargs");
  trargsEl.dataset.notchLabel = `Tool arguments (JSON) — ${t.name}`;
  trargsEl.dataset.notchContext = `The raw JSON arguments for the router tool "${t.name}" — ${t.description || "a router tool"}. Parameters: ${propKeys.map((k2) => { const p2 = props[k2]; const ty = Array.isArray(p2.type) ? p2.type[0] : (p2.type || "string"); return k2 + " (" + ty + (required.has(k2) ? ", required" : "") + ")"; }).join(", ") || "none — an empty object {} is correct"}. The JSON must parse and match that schema. The form controls above and this JSON stay in sync. Ask the AI to build arguments from a plain-words goal, explain a parameter, or fix a JSON syntax error.`;
  if (!propKeys.length) {
    container.innerHTML = `<div class="dim" style="font-size:12px;padding:8px">This tool requires no input parameters. Click <b>Execute Tool</b> to run.</div>`;
    $("#trargs").value = "{}";
    return;
  }

  propKeys.forEach((k) => {
    const p = props[k];
    const isReq = required.has(k);
    // Untyped or union types that admit structure, holding a non-string value,
    // edit as JSON so the value survives the round trip unchanged.
    const types = Array.isArray(p.type) ? p.type : p.type ? [p.type] : [];
    const structural = !types.length || types.some((x) => x === "object" || x === "array");
    const type = structural && curVals[k] !== undefined && typeof curVals[k] !== "string" && !types.includes("number") && !types.includes("integer") && !types.includes("boolean")
      ? "json" : (types[0] || "string");
    const group = document.createElement("div");
    group.className = "tool-form-group";

    const labelRow = document.createElement("div");
    labelRow.className = "tool-form-label";
    labelRow.innerHTML = `<div><b>${esc(k)}</b>${isReq ? `<span class="req">* required</span>` : ""}</div><span class="type-badge">${esc(type)}${p.enum ? " enum" : ""}</span>`;
    group.appendChild(labelRow);

    if (p.description) {
      const desc = document.createElement("div");
      desc.className = "tool-form-desc";
      desc.textContent = p.description;
      group.appendChild(desc);
    }

    let inputEl;
    // Only fields present in the arguments (or required) are emitted; the
    // schema default is a placeholder, not a value the form invents.
    const present = curVals[k] !== undefined;
    const curVal = present ? curVals[k] : "";

    if (p.enum && Array.isArray(p.enum)) {
      inputEl = document.createElement("select");
      inputEl.className = "tool-form-in";
      if (!isReq) {
        const none = document.createElement("option");
        none.value = ""; none.textContent = p.default !== undefined ? `— default: ${p.default}` : "— unset";
        inputEl.appendChild(none);
      }
      p.enum.forEach((opt) => {
        const o = document.createElement("option");
        o.value = opt; o.textContent = opt;
        if (opt === curVal) o.selected = true;
        inputEl.appendChild(o);
      });
    } else if (type === "boolean") {
      const row = document.createElement("div");
      row.className = "row";
      inputEl = document.createElement("input");
      inputEl.type = "checkbox";
      inputEl.checked = present ? Boolean(curVal) : Boolean(p.default);
      const span = document.createElement("span");
      span.textContent = "Enable";
      span.className = "mid";
      span.style.fontSize = "12px";
      row.append(inputEl, span);
      group.appendChild(row);
    } else if (type === "number" || type === "integer") {
      inputEl = document.createElement("input");
      inputEl.type = "number";
      inputEl.className = "tool-form-in";
      inputEl.value = present ? curVal : "";
      if (p.default !== undefined) inputEl.placeholder = `default ${p.default}`;
      if (p.minimum !== undefined) inputEl.min = p.minimum;
      if (p.maximum !== undefined) inputEl.max = p.maximum;
      if (type === "number") inputEl.step = "any";
    } else if (type === "string") {
      const isMulti = (typeof curVal === "string" && curVal.includes("\n")) || /^(text|other|content|body|code|expression|query|prompt|template|patch|notes|replacement)$/.test(k) || (p.description && /expression|content|script|body|code/i.test(p.description));
      if (isMulti) {
        inputEl = document.createElement("textarea");
        inputEl.rows = 3;
        inputEl.className = "tool-form-in";
        inputEl.style.fontFamily = "var(--mono)";
        inputEl.value = typeof curVal === "string" ? curVal : JSON.stringify(curVal);
      } else {
        inputEl = document.createElement("input");
        inputEl.type = "text";
        inputEl.className = "tool-form-in";
        inputEl.value = typeof curVal === "string" ? curVal : (curVal !== undefined ? String(curVal) : "");
      }
    } else {
      // array, object, or a structural union (JSON)
      inputEl = document.createElement("textarea");
      inputEl.rows = 3;
      inputEl.className = "tool-form-in";
      inputEl.style.fontFamily = "var(--mono)";
      inputEl.value = present ? (typeof curVal === "string" ? curVal : JSON.stringify(curVal, null, 2)) : "";
      inputEl.placeholder = type === "array" ? "[ … ]  (JSON)" : type === "object" ? "{ … }  (JSON)" : "JSON value";
    }
    if (inputEl && (present || isReq)) inputEl.dataset.set = "1";

    if (inputEl && inputEl.type !== "checkbox") group.appendChild(inputEl);

    // Two-way sync to #trargs
    const syncToArgs = () => {
      const obj = collectFormValues(t);
      $("#trargs").value = JSON.stringify(obj, null, 2);
      $("#json-valid-stat").textContent = "Valid JSON";
      $("#json-valid-stat").className = "dim";
    };

    if (inputEl) {
      inputEl.dataset.field = k;
      inputEl.dataset.type = type;
      // AI tab on every generated control, with the tool + parameter
      // context baked in. Applying an answer fires input/change, which
      // syncs the JSON view too. (Checkboxes carry no editable content.)
      if (inputEl.type !== "checkbox") {
        inputEl.dataset.notch = "";
        inputEl.dataset.notchLabel = `${t.name} — ${k}`;
        inputEl.dataset.notchContext = `Argument "${k}" of the router tool "${t.name}" — ${t.description || "a router tool"}. Type: ${type}${isReq ? " (required)" : " (optional)"}.${p.description ? " " + p.description : ""}${Array.isArray(p.enum) ? " Must be one of: " + p.enum.join(", ") + "." : ""} This control and the Arguments JSON view stay in sync — applying an AI answer here updates both, and the workbench validates the call against the tool schema when it runs.`;
      }
      const touch = () => { inputEl.dataset.set = "1"; syncToArgs(); };
      inputEl.addEventListener("input", touch);
      inputEl.addEventListener("change", touch);
    }

    container.appendChild(group);
  });

  // initial sync
  syncToArgsFromForm(t);
  mountNotches();
}

function syncToArgsFromForm(t) {
  const obj = collectFormValues(t);
  $("#trargs").value = JSON.stringify(obj, null, 2);
}

// Emits exactly the fields that carry a value: set by the arguments, required,
// or touched. Clearing an optional field removes it; required fields are
// always sent so the server reports what is missing.
function collectFormValues(t) {
  const container = $("#tool-form-controls");
  const required = new Set(t.parameters?.required ?? []);
  const obj = {};
  for (const el of container.querySelectorAll("[data-field]")) {
    const k = el.dataset.field;
    const type = el.dataset.type;
    if (!el.dataset.set) continue;
    if (el.type === "checkbox") { obj[k] = el.checked; continue; }
    const raw = el.value;
    if (raw === "" && !required.has(k)) continue;
    if (type === "number" || type === "integer") {
      const n = Number(raw);
      obj[k] = raw !== "" && Number.isFinite(n) ? n : raw;
    } else if (type === "object" || type === "array" || type === "json") {
      try { obj[k] = JSON.parse(raw); } catch { obj[k] = raw; }
    } else {
      obj[k] = raw;
    }
  }
  return obj;
}

// Reads the live form controls (not the cached JSON view) so whatever the
// admin last typed is exactly what gets sent. Optional fields carry the
// admin default override when the admin left them untouched.
function collectFormValuesForSend(t) {
  const container = $("#tool-form-controls");
  const required = new Set(t.parameters?.required ?? []);
  const defaults = toolParamDefaults[t.name] ?? {};
  const obj = {};
  for (const el of container.querySelectorAll("[data-field]")) {
    const k = el.dataset.field;
    const type = el.dataset.type;
    if (el.type === "checkbox") { obj[k] = el.checked; continue; }
    const raw = el.value;
    if (raw === "") {
      if (required.has(k)) obj[k] = "";          // required → server reports missing
      else if (defaults[k] !== undefined) obj[k] = defaults[k];  // admin default
      continue;
    }
    if (type === "number" || type === "integer") {
      const n = Number(raw);
      obj[k] = raw !== "" && Number.isFinite(n) ? n : raw;
    } else if (type === "object" || type === "array" || type === "json") {
      try { obj[k] = JSON.parse(raw); } catch { obj[k] = raw; }
    } else {
      obj[k] = raw;
    }
  }
  return obj;
}


// ---- Admin default values per parameter --------------------------------
function renderAdminDefaults(t) {
  const card = $("#wb-admin-defaults");
  const list = $("#wb-admin-defaults-list");
  const props = t.parameters?.properties ?? {};
  const required = new Set(t.parameters?.required ?? []);
  const defaults = toolParamDefaults[t.name] ?? {};
  if (!t.admin || !Object.keys(props).length) { card.hidden = true; return; }
  card.hidden = false;
  $("#wb-ad-stat").textContent = Object.keys(defaults).length + " override(s)";
  list.innerHTML = Object.keys(props).map((k) => {
    const p = props[k];
    const types = Array.isArray(p.type) ? p.type : p.type ? [p.type] : [];
    const type = types[0] || "string";
    const cur = defaults[k] !== undefined ? String(defaults[k]) : "";
    const isReq = required.has(k);
    return `<div class="row" style="gap:8px;align-items:center">
      <div style="flex:1;min-width:0">
        <div class="lbl" style="font-size:11.5px">${esc(k)}${isReq ? " <span class='req'>*</span>" : ""}</div>
        <div class="dim" style="font-size:10.5px">${esc(type)}${p.description ? " — " + esc(p.description) : ""}</div>
      </div>
      <input class="tool-form-in ad-value" value="${esc(cur)}" data-param="${k}"
        placeholder="${isReq ? "required" : p.default !== undefined ? "default " + p.default : "unset"}">
      <button class="btn q" data-param="${k}" data-action="ad-set" style="font-size:11px">Set default</button>
      <button class="btn q" data-param="${k}" data-action="ad-clear" style="font-size:11px;color:var(--bad)">Clear</button>
    </div>`;
  }).join("");
}

$("#wb-admin-defaults-list")?.addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-action]");
  if (!b || !activeTool) return;
  const k = b.dataset.param;
  const action = b.dataset.action;
  const row = b.closest(".row");
  const input = row ? row.querySelector(".ad-value") : null;
  const value = input ? input.value : undefined;
  const base = "/v1/tools/" + encodeURIComponent(activeTool.name) + "/parameter-defaults";
  try {
    if (action === "ad-set") {
      await req(base, { method: "POST", admin: true, body: { parameter: k, value } });
      toolParamDefaults[activeTool.name] = { ...(toolParamDefaults[activeTool.name] ?? {}), [k]: value };
    } else {
      await req(base + "?parameter=" + encodeURIComponent(k), { method: "DELETE", admin: true });
      if (toolParamDefaults[activeTool.name]) delete toolParamDefaults[activeTool.name][k];
    }
    $("#wb-ad-stat").textContent = Object.keys(toolParamDefaults[activeTool.name] ?? {}).length + " override(s)";
    buildToolFormControls(activeTool);
    renderAdminDefaults(activeTool);
    toast(action === "ad-set" ? "Default saved" : "Default cleared");
  } catch (err) {
    toast(action + " default failed: " + err.message, true);
  }
});

// ---- AI-assisted code editor (admin action) ----------------------------
let aceProposal = null;

function openAceEditor(t) {
  $("#ace-tool").textContent = t.name;
  $("#ace-name").value = t.name;
  $("#ace-kind").value = t.kind || "compute";
  $("#ace-desc").value = t.description || "";
  $("#ace-admin").checked = t.admin === true;
  $("#ace-params").value = JSON.stringify(t.parameters ?? { type: "object", properties: {} }, null, 2);
  $("#ace-code").value = t.code ? String(t.code) : "// args is validated against the parameters schema.\n// api exposes { fetch, kv, namespace, signal, now, locals }.\nreturn { ok: true };\n";
  aceProposal = null;
  $("#ace-proposal").style.display = "none";
  $("#ace-proposal").textContent = "";
  $("#ace-stat").textContent = "";
  $("#ai-code-editor").showModal();
}

$("#ace-close")?.addEventListener("click", () => { $("#ai-code-editor").close(); });
$("#ai-code-editor")?.addEventListener("click", (e) => { if (e.target === $("#ai-code-editor")) $("#ai-code-editor").close(); });

$("#ace-ask")?.addEventListener("click", async () => {
  const prompt = $("#ace-prompt").value.trim();
  if (!prompt) { toast("describe the tool first", true); return; }
  const btn = $("#ace-ask");
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = "asking…";
  try {
    const sys = "You write kono-router tools. A tool is a JavaScript function body receiving `args` (validated against a JSON Schema) and `api` ({ fetch, kv, namespace, signal, now, locals }), returning a JSON-serializable result. Output the COMPLETE function body inside a single triple-backtick code block (javascript), nothing else. Keep it small and side-effect-light unless the user explicitly asks for network or KV access.";
    const j = await req("/v1/chat/completions", { method: "POST", body: { model: "free:auto", messages: [{ role: "system", content: sys }, { role: "user", content: prompt }] } });
    if (j?.error) throw new Error(j.error.message || "chat failed");
    const text = j?.choices?.[0]?.message?.content ?? "";
    const m = text.match(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/);
    aceProposal = m ? m[1].replace(/\n$/, "") : null;
    $("#ace-proposal").style.display = aceProposal ? "block" : "none";
    $("#ace-proposal").textContent = aceProposal ?? "(no code block found)";
    $("#ace-stat").textContent = aceProposal ? "Proposal ready — Apply to copy it into the code editor." : "The AI didn't return a code block.";
  } catch (err) {
    toast("AI request failed: " + err.message, true);
    btn.disabled = false; btn.textContent = old;
    return;
  }
  btn.disabled = false; btn.textContent = old;
});

$("#ace-apply-proposal")?.addEventListener("click", () => {
  if (!aceProposal) return;
  $("#ace-code").value = aceProposal;
  $("#ace-stat").textContent = "Proposal applied to the code editor.";
});

$("#ace-forge")?.addEventListener("click", async () => {
  const name = $("#ace-name").value.trim();
  if (!/^[a-z0-9_]{1,64}$/.test(name)) { toast("invalid tool name", true); return; }
  let parameters;
  try { parameters = JSON.parse($("#ace-params").value); } catch { toast("parameters must be valid JSON", true); return; }
  const body = {
    name, description: $("#ace-desc").value.trim(), parameters,
    code: $("#ace-code").value,
    kind: $("#ace-kind").value || "compute",
    admin: $("#ace-admin").checked,
  };
  try {
    const d = await req("/v1/tools/forge", { method: "POST", admin: true, body });
    $("#ace-stat").textContent = "Forged " + d.forged + " (" + d.kind + ") · " + d.tools_total + " tools";
    toast("Tool forged");
    $("#ai-code-editor").close();
    loadTools();
  } catch (err) {
    toast("forge failed: " + err.message, true);
  }
});

$("#ace-link-chat")?.addEventListener("click", () => {
  const name = $("#ace-name").value.trim() || $("#ace-tool").textContent;
  $("#ai-code-editor").close();
  go("chat");
  const cinput = $("#cinput");
  if (cinput) cinput.value = "✦ AI code editor: " + name + " is ready in the workbench. Forge/save it, then call it from chat or the Tools test console.";
});
