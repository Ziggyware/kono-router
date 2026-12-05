function renderActiveTool(t) {
  if (!t) return;
  activeTool = t;
  $("#trname").value = t.name;
  $("#wb-tool-name").textContent = t.name;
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

  // Build Dynamic Form Controls
  buildToolFormControls(t);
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

  const propKeys = Object.keys(props);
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

