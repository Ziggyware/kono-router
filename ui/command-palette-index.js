// Palette index sources: EVERY setting/configuration and EVERY tool with
// its properties and values, generated live at search time so current
// values are always shown. The engine (command-palette.js) calls
// konoPaletteSources.settings(query, fuzzy) / .tools(query, fuzzy).
// Secret values (passwords, keys, tokens) are never indexed or shown —
// those items only open the control that owns them.
(function paletteIndex() {
  const SECRET = /(password|passwd|secret|token|credential|api[_-]?key|cadm|(^|[-_])key$|(^|[-_])adm$)/i;
  const fmt = (v) => {
    if (v === undefined) return "";
    // Objects are redacted key-by-key so a defaults/args blob can never
    // echo a secret value into a name, sub-line or search string.
    const s = typeof v === "string" ? v
      : JSON.stringify(v, (k, val) => SECRET.test(k) ? "(hidden)" : val);
    return (s ?? String(v)).slice(0, 140);
  };
  const shown = (key, v) => SECRET.test(key) ? "(hidden)" : fmt(v);
  // Score one candidate; query "" lists everything (engine caps display).
  const hit = (query, fuzzy, item, search) => {
    const score = query ? fuzzy(query, search) : 0;
    return score >= 0 ? { ...item, score } : null;
  };
  const collect = (query, fuzzy, build) => {
    const out = [];
    const add = (item, search) => { const h = hit(query, fuzzy, item, search); if (h) out.push(h); };
    build(add);
    return out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  };
  const copyValue = (label, value) => () => {
    navigator.clipboard?.writeText(fmt(value)).catch(() => {});
    toast(`${label}: ${shown(label, value)}`);
  };
  // Open Options on the page that owns a control, unfold disclosures,
  // scroll it into view and focus it.
  function openControl(el) {
    if (!el) return;
    go("chat"); openSettings();
    requestAnimationFrame(() => {
      const page = el.closest('[id^="settings-"]');
      if (page?.id) $(`[data-settings-target="${page.id}"]`)?.click();
      for (let n = el.parentElement; n; n = n.parentElement) if (n.tagName === "DETAILS") n.open = true;
      el.scrollIntoView?.({ block: "center" });
      el.focus?.(); el.select?.();
    });
  }
  const setPref = (key, value) => () => {
    preferences = parsePreferences({ ...preferences, [key]: value });
    persistPreferences(PREFERENCES[key]?.group);
    applyPreferences();
    toast(`${PREFERENCES[key]?.label || key}: ${PREFERENCES[key]?.choices?.[value] ?? value}`);
  };
  const setParam = (id, value) => () => {
    const el = $("#" + id);
    if (!el) return;
    if (el.type === "checkbox") el.checked = value === true;
    else el.value = String(value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    if (typeof saveParams === "function") saveParams();
    toast(`${id}: ${fmt(value)}`);
  };
  const controlLabel = (el) => {
    const row = el.closest(".setrow");
    const text = el.getAttribute("aria-label") || el.title
      || document.querySelector(`label[for="${el.id}"]`)?.textContent
      || row?.querySelector(".lbl")?.textContent
      || (el.tagName === "BUTTON" ? el.textContent : "")
      || el.placeholder || el.id;
    return String(text || el.id).replace(/\s+/g, " ").trim().slice(0, 90) || el.id;
  };

  // ---------- settings & configurations ----------
  function settingsItems(query, fuzzy) {
    return collect(query, fuzzy, (add) => {
      // 1. Every preference in the schema, with every value it can take.
      for (const [key, rule] of Object.entries(PREFERENCES)) {
        const cur = preferences[key];
        const base = `setting config preference ${key} ${rule.label} ${rule.group || ""} ${rule.hint || ""} current ${shown(key, cur)} default ${shown(key, rule.default)}`;
        const sub = (extra) => `${key}${rule.group ? " · " + rule.group : ""} · ${extra}`;
        if (rule.choices) {
          for (const [value, label] of Object.entries(rule.choices)) {
            add({
              name: `Setting: ${rule.label} = ${label}`, icon: "⚙", hint: "setting",
              sub: sub(cur === value ? "current" : `current: ${rule.choices[cur] ?? cur}`),
              run: setPref(key, value),
            }, `${base} ${value} ${label}`);
          }
        } else if (typeof rule.default === "boolean") {
          for (const value of [true, false]) {
            add({
              name: `Setting: ${rule.label} = ${value ? "On" : "Off"}`, icon: "⚙", hint: "setting",
              sub: sub(cur === value ? "current" : `current: ${cur ? "On" : "Off"}`),
              run: setPref(key, value),
            }, `${base} ${value ? "on true enabled" : "off false disabled"}`);
          }
        } else {
          const range = rule.color ? "color" : `${rule.min}–${rule.max}`;
          add({
            name: `Setting: ${rule.label} = ${shown(key, cur)}`, icon: "⚙", hint: "setting",
            sub: sub(`${range} · default ${shown(key, rule.default)}`),
            run: () => {
              const el = $(`#pref-${key}`);
              if (el) return openControl(el);
              // Unrendered numeric (timing_*): set it directly.
              const next = prompt(`${rule.label} (${range})`, String(cur));
              if (next === null) return;
              const n = Number(next);
              if (!Number.isInteger(n) || n < rule.min || n > rule.max) { toast(`must be an integer ${range}`, true); return; }
              setPref(key, n)();
            },
          }, base);
          if (cur !== rule.default) {
            add({
              name: `Setting: ${rule.label} — reset to default (${shown(key, rule.default)})`,
              icon: "⚙", hint: "setting", sub: sub(`current: ${shown(key, cur)}`),
              run: setPref(key, rule.default),
            }, `${base} reset default`);
          }
        }
      }
      // 2. Every chat/generation parameter, with every option value.
      for (const id of (typeof PARAMS !== "undefined" ? PARAMS : [])) {
        const el = $("#" + id);
        if (!el) continue;
        const label = controlLabel(el);
        const def = KONO_CONFIG?.chatParams?.[id];
        const cur = el.type === "checkbox" ? el.checked : el.value;
        const base = `setting config parameter generation sampling ${id} ${label} current ${shown(id, cur)} default ${shown(id, def)}`;
        if (el.tagName === "SELECT") {
          for (const opt of el.options) {
            add({
              name: `Setting: ${label} = ${opt.textContent.trim() || opt.value}`, icon: "⚙", hint: "parameter",
              sub: `${id} · ${el.value === opt.value ? "current" : `current: ${el.value}`}`,
              run: setParam(id, opt.value),
            }, `${base} ${opt.value} ${opt.textContent}`);
          }
        } else if (el.type === "checkbox") {
          for (const value of [true, false]) {
            add({
              name: `Setting: ${label} = ${value ? "On" : "Off"}`, icon: "⚙", hint: "parameter",
              sub: `${id} · ${cur === value ? "current" : `current: ${cur ? "On" : "Off"}`}`,
              run: setParam(id, value),
            }, `${base} ${value ? "on true" : "off false"}`);
          }
        } else {
          add({
            name: `Setting: ${label} = ${shown(id, cur) || "(empty)"}`, icon: "⚙", hint: "parameter",
            sub: `${id} · default ${shown(id, def) || "(empty)"}`,
            run: () => openControl(el),
          }, base);
          if (def !== undefined && String(cur) !== String(def)) {
            add({
              name: `Setting: ${label} — reset to default (${shown(id, def) || "empty"})`,
              icon: "⚙", hint: "parameter", sub: `${id} · current: ${shown(id, cur)}`,
              run: setParam(id, def),
            }, `${base} reset default`);
          }
        }
      }
      // 3. Every other control in Options (connection, environment server
      //    settings, specific endpoints, data, resets…), with its values.
      const covered = new Set([...(typeof PARAMS !== "undefined" ? PARAMS : []), "settings-search"]);
      for (const el of $$("#side input, #side select, #side textarea, #side button")) {
        if (!el.id || covered.has(el.id) || el.id.startsWith("pref-")) continue;
        if (el.dataset.settingsTarget) continue; // Options pages are commands
        const label = controlLabel(el);
        const secret = el.type === "password" || SECRET.test(el.id) || SECRET.test(label);
        const page = el.closest('[id^="settings-"]')?.id || "settings";
        const base = `setting config options ${el.id} ${label} ${page} ${el.type || el.tagName.toLowerCase()}`;
        if (el.tagName === "BUTTON") {
          add({
            name: `Setting: ${label}`, icon: "⚙", hint: "options",
            sub: `${el.id} · ${page}`,
            run: () => { go("chat"); openSettings(); requestAnimationFrame(() => el.click()); },
          }, base);
        } else if (el.tagName === "SELECT") {
          for (const opt of el.options) {
            add({
              name: `Setting: ${label} = ${opt.textContent.trim() || opt.value}`, icon: "⚙", hint: "options",
              sub: `${el.id} · ${el.value === opt.value ? "current" : `current: ${el.value}`}`,
              run: () => {
                el.value = opt.value;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
                toast(`${label}: ${opt.textContent.trim() || opt.value}`);
              },
            }, `${base} ${opt.value} ${opt.textContent}`);
          }
        } else if (el.type === "checkbox") {
          for (const value of [true, false]) {
            add({
              name: `Setting: ${label} = ${value ? "On" : "Off"}`, icon: "⚙", hint: "options",
              sub: `${el.id} · ${el.checked === value ? "current" : `current: ${el.checked ? "On" : "Off"}`}`,
              run: () => {
                el.checked = value;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
                toast(`${label}: ${value ? "On" : "Off"}`);
              },
            }, `${base} ${value ? "on true" : "off false"}`);
          }
        } else {
          add({
            name: `Setting: ${label}${secret ? "" : ` = ${fmt(el.value) || "(empty)"}`}`,
            icon: "⚙", hint: "options",
            sub: `${el.id} · ${page}${secret ? " · secret value hidden" : ""}`,
            run: () => openControl(el),
          }, secret ? base : `${base} ${el.value}`);
        }
      }
      // 4. Task modes: toggle each, plus every property and value.
      if (typeof TASK_MODES !== "undefined") {
        const selected = typeof readSelectedModes === "function" ? readSelectedModes() : [];
        for (const mode of Object.values(TASK_MODES)) {
          add({
            name: `Mode: ${mode.label} — ${selected.includes(mode.id) ? "selected, toggle off" : "toggle on"}`,
            icon: "◆", hint: "task mode",
            sub: `${mode.id} · tools ${mode.tools} · ${mode.workStyle} · verify ${mode.verify}`,
            run: () => { toggleMode(mode.id); toast(`mode ${mode.label}: ${readSelectedModes().join(", ")}`); },
          }, `mode task ${mode.id} ${mode.label} ${mode.tools} ${mode.workStyle} ${mode.verify} ${mode.directive} ${mode.outputShape}`);
          for (const [prop, value] of Object.entries(mode)) {
            add({
              name: `Mode: ${mode.label} · ${prop} = ${fmt(value)}`, icon: "◆", hint: "task mode",
              sub: `${mode.id}.${prop}`,
              run: copyValue(`${mode.id}.${prop}`, value),
            }, `mode task ${mode.id} ${mode.label} ${prop} ${fmt(value)}`);
          }
        }
        for (const [table, label] of [[WORK_STYLES, "Work style"], [VERIFY_LEVELS, "Verify level"], [SHOW_ME_LEVELS, "Show me level"]]) {
          for (const [name, values] of Object.entries(table ?? {})) {
            for (const [prop, value] of Object.entries(values)) {
              add({
                name: `Setting: ${label} ${name} · ${prop} = ${fmt(value)}`, icon: "◆", hint: "behavior",
                sub: `${label.toLowerCase()}.${name}.${prop}`,
                run: copyValue(`${name}.${prop}`, value),
              }, `setting behavior ${label} ${name} ${prop} ${fmt(value)}`);
            }
          }
        }
      }
      // 5. Models: lanes + full catalog, sort presets and weight values.
      const setModel = (id) => () => {
        const el = $("#cmodel");
        if (el) { el.value = id; el.dispatchEvent(new Event("input", { bubbles: true })); }
        store.set("cmodel", id);
        go("chat"); toast(`model: ${id}`);
      };
      const currentModel = $("#cmodel")?.value || store.get("cmodel", "");
      for (const id of KONO_CONFIG?.models?.lanes ?? []) {
        add({
          name: `Model: ${id}`, icon: "◎", hint: "model lane",
          sub: currentModel === id ? "current" : `current: ${currentModel}`,
          run: setModel(id),
        }, `model lane ${id}`);
      }
      if (typeof catalog !== "undefined" && typeof groupedModels === "function") {
        for (const group of groupedModels(catalog)) {
          for (const m of group.items) {
            const meta = m.meta ?? {};
            const bits = [group.vendor, meta.context && `ctx ${meta.context}`, meta.iq && `iq ${meta.iq}`,
              meta.ttft && `ttft ${Math.round(meta.ttft)}ms`, meta.tps && `${Math.round(meta.tps)} tok/s`,
              meta.reliability && `rel ${Math.round(meta.reliability * 100)}%`,
              meta.reasoning && "reasoning", meta.vision && "vision", meta.coding && "coding",
              meta.tools && "tools"].filter(Boolean).join(" · ");
            add({
              name: `Model: ${m.id}`, icon: "◎", hint: "model",
              sub: `${bits}${currentModel === m.id ? " · current" : ""}`,
              run: setModel(m.id),
            }, `model ${m.id} ${m.name} ${bits}`);
          }
        }
      }
      if (typeof MODEL_WEIGHT_PRESETS !== "undefined") {
        for (const [name, weights] of Object.entries(MODEL_WEIGHT_PRESETS)) {
          add({
            name: `Setting: Model sort = ${name}`, icon: "◎", hint: "model sort",
            sub: Object.entries(weights).map(([k, v]) => `${k} ${v}`).join(" · "),
            run: () => {
              cmodelSort = name; cmodelWeights = { ...weights };
              store.set("cmodelSort", name); store.set("cmodelWeights", cmodelWeights);
              globalThis.refreshCmodelMenu?.(); toast(`model sort: ${name}`);
            },
          }, `setting model sort weights ${name} ${fmt(weights)}`);
          for (const [axis, value] of Object.entries(weights)) {
            add({
              name: `Setting: Model sort ${name} · ${axis} weight = ${value}`, icon: "◎", hint: "model sort",
              sub: `current ${axis} weight: ${cmodelWeights?.[axis] ?? "?"}`,
              run: copyValue(`${name}.${axis}`, value),
            }, `setting model sort weight ${name} ${axis} ${value}`);
          }
        }
        for (const axis of ["quality", "speed", "context", "reliability", "coding"]) {
          for (let value = 0; value <= 5; value++) {
            add({
              name: `Setting: Model ${axis} weight = ${value}`, icon: "◎", hint: "model sort",
              sub: `current: ${cmodelWeights?.[axis] ?? "?"} · custom weights`,
              run: () => {
                cmodelSort = "custom"; cmodelWeights = { ...cmodelWeights, [axis]: value };
                store.set("cmodelSort", "custom"); store.set("cmodelWeights", cmodelWeights);
                globalThis.refreshCmodelMenu?.(); toast(`model ${axis} weight: ${value}`);
              },
            }, `setting model sort weight ${axis} ${value}`);
          }
        }
      }
      // 6. Built-in configuration values (KONO_CONFIG), flattened.
      const flatten = (obj, path) => {
        for (const [key, value] of Object.entries(obj ?? {})) {
          const p = path ? `${path}.${key}` : key;
          if (value && typeof value === "object") flatten(value, p);
          else add({
            name: `Config: ${p} = ${shown(p, value)}`, icon: "⚙", hint: "config",
            sub: "built-in default (copy)",
            run: copyValue(p, value),
          }, `config configuration default ${p} ${shown(p, value)}`);
        }
      };
      flatten(KONO_CONFIG, "");
      // 7. Appearance + workspace toggles stored outside the schema.
      for (const value of ["auto", "dark", "light"]) {
        add({
          name: `Setting: Appearance = ${value}`, icon: "⚙", hint: "appearance",
          sub: `theme · current: ${typeof themePref !== "undefined" ? themePref : "?"}`,
          run: () => setTheme(value),
        }, `setting appearance theme ${value}`);
      }
      for (const value of ["comfortable", "compact"]) {
        add({
          name: `Setting: Density = ${value}`, icon: "⚙", hint: "appearance",
          sub: `density · current: ${typeof densityPref !== "undefined" ? densityPref : "?"}`,
          run: () => setDensity(value),
        }, `setting appearance density ${value}`);
      }
      for (const value of [true, false]) {
        add({
          name: `Setting: Reduced motion = ${value ? "On" : "Off"}`, icon: "⚙", hint: "appearance",
          sub: `reduced · current: ${typeof reducedPref !== "undefined" && reducedPref ? "On" : "Off"}`,
          run: () => { setReduced(value); const el = $("#set-reduced"); if (el) el.checked = value; },
        }, `setting appearance reduced motion ${value ? "on" : "off"}`);
        add({
          name: `Setting: Workspace auto-fix = ${value ? "On" : "Off"}`, icon: "⚙", hint: "workspace",
          sub: `wsp.autofix · current: ${store.get("wsp.autofix") ? "On" : "Off"}`,
          run: setParam("pauto-fix", value),
        }, `setting workspace autofix auto-fix ${value ? "on" : "off"}`);
        add({
          name: `Setting: Restore preview on open = ${value ? "On" : "Off"}`, icon: "⚙", hint: "workspace",
          sub: `wsp.restorePreview · current: ${store.get("wsp.restorePreview") ? "On" : "Off"}`,
          run: () => { store.set("wsp.restorePreview", value); toast(`restore preview: ${value ? "on" : "off"}`); },
        }, `setting workspace restore preview ${value ? "on" : "off"}`);
        add({
          name: `Setting: Desktop auto-open workspace = ${value ? "On" : "Off"}`, icon: "⚙", hint: "workspace",
          sub: `wsp.autoDesktop · current: ${store.get("wsp.autoDesktop", false) ? "On" : "Off"}`,
          run: () => { store.set("wsp.autoDesktop", value); toast(`desktop auto-open: ${value ? "on" : "off"}`); },
        }, `setting workspace desktop auto-open ${value ? "on" : "off"}`);
      }
    });
  }

  // ---------- tools, properties and values ----------
  function openTool(name, preset) {
    go("tools");
    tpOpen = name; tpFilter = "all";
    const q = $("#tp-q"); if (q) q.value = "";
    renderTools();
    requestAnimationFrame(() => {
      const row = [...document.querySelectorAll(".tp-row")].find((r) => r.dataset.tool === name);
      row?.scrollIntoView?.({ block: "center" });
      const args = row?.querySelector(".tp-args");
      if (args && preset !== undefined) args.value = JSON.stringify(preset, null, 2);
      args?.focus();
    });
  }
  async function toolRequest(name, path, method, done) {
    try {
      await req(`/v1/tools/${encodeURIComponent(name)}${path}`, { method, admin: true, body: method === "POST" ? {} : undefined });
      toast(done);
      await loadTools();
      if (typeof renderToolSettings === "function") renderToolSettings();
    } catch (e) { toast(e.message, true); }
  }
  // Flatten a JSON-schema node into property paths with every constraint
  // and enum/default value, so each is individually searchable.
  function schemaRows(schema, path, required, out, depth = 0) {
    if (!schema || typeof schema !== "object" || depth > 6) return;
    const type = Array.isArray(schema.type) ? schema.type.join("|") : schema.type || "any";
    out.push({ path, type, required, schema });
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      schemaRows(sub, path ? `${path}.${key}` : key, (schema.required ?? []).includes(key), out, depth + 1);
    }
    if (schema.items) schemaRows(schema.items, `${path}[]`, false, out, depth + 1);
    for (const [i, sub] of (schema.anyOf ?? schema.oneOf ?? []).entries()) {
      schemaRows(sub, `${path}|${i}`, false, out, depth + 1);
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      schemaRows(schema.additionalProperties, `${path}.*`, false, out, depth + 1);
    }
  }
  function toolItems(query, fuzzy) {
    const tools = typeof toolList !== "undefined" ? toolList : [];
    return collect(query, fuzzy, (add) => {
      for (const t of tools) {
        const s = (typeof toolSkills !== "undefined" ? toolSkills[t.name] : null) ?? {};
        const category = typeof toolCategoryOf === "function" ? toolCategoryOf(t) : "";
        const state = t.disabled ? "OFF" : "ON";
        const base = `tool ${t.name} ${(t.aliases ?? []).join(" ")} ${t.kind || ""} ${category} ${t.description || ""} ${state}`;
        add({
          name: `Tool: ${t.name}`, icon: "⚒", hint: `tool · ${state}`,
          sub: `${category}${t.kind ? " · " + t.kind : ""} · ${t.description || ""}`.slice(0, 160),
          run: () => openTool(t.name),
        }, base);
        add({
          name: `Tool: ${t.name} — run`, icon: "⚒", hint: "tool action",
          sub: `arguments: ${fmt(exampleArgs(t.name))}`,
          run: () => openTool(t.name, exampleArgs(t.name)),
        }, `${base} run execute arguments ${fmt(exampleArgs(t.name))}`);
        add({
          name: `Tool: ${t.name} — ${t.disabled ? "enable" : "disable"}`, icon: "⚒", hint: "tool action",
          sub: `currently ${state}`,
          run: () => toolRequest(t.name, t.disabled ? "/enable" : "/disable", "POST", `${t.name} ${t.disabled ? "enabled" : "disabled"}`),
        }, `${base} ${t.disabled ? "enable on" : "disable off"}`);
        // Every scalar property of the tool record itself.
        for (const [prop, value] of Object.entries(t)) {
          if (prop === "parameters" || prop === "parameterDefaults") continue;
          add({
            name: `Tool: ${t.name} · ${prop} = ${shown(prop, value)}`, icon: "⚒", hint: "tool property",
            sub: `${t.name}.${prop}`,
            run: copyValue(`${t.name}.${prop}`, value),
          }, `${base} property ${prop} ${shown(prop, value)}`);
        }
        // Usage stats and errors.
        for (const [prop, value] of Object.entries(s)) {
          add({
            name: `Tool: ${t.name} · stats.${prop} = ${fmt(value)}`, icon: "⚒", hint: "tool stats",
            sub: `${t.name} usage`,
            run: copyValue(`${t.name}.stats.${prop}`, value),
          }, `${base} stats usage ${prop} ${fmt(value)}`);
        }
        // Saved parameter defaults: each key/value, plus clear.
        const defaults = t.parameterDefaults ?? {};
        for (const [key, value] of Object.entries(defaults)) {
          add({
            name: `Tool: ${t.name} · default ${key} = ${shown(key, value)}`, icon: "⚒", hint: "tool default",
            sub: "saved parameter default (opens run box)",
            run: () => openTool(t.name, { ...exampleArgs(t.name), [key]: value }),
          }, `${base} parameter default ${key} ${shown(key, value)}`);
        }
        if (Object.keys(defaults).length) {
          add({
            name: `Tool: ${t.name} — clear parameter defaults (${Object.keys(defaults).length})`,
            icon: "⚒", hint: "tool action", sub: fmt(defaults),
            run: () => toolRequest(t.name, "/parameter-defaults", "DELETE", `${t.name}: defaults cleared`),
          }, `${base} clear parameter defaults ${fmt(defaults)}`);
        }
        // Parameter schema: every property path, constraint and value.
        const rows = [];
        schemaRows(t.parameters, "", false, rows);
        for (const row of rows) {
          if (!row.path) continue;
          const sch = row.schema;
          const facts = [
            row.type, row.required ? "required" : "optional",
            sch.description, sch.default !== undefined && `default ${fmt(sch.default)}`,
            sch.minimum !== undefined && `min ${sch.minimum}`, sch.maximum !== undefined && `max ${sch.maximum}`,
            sch.minLength !== undefined && `minLength ${sch.minLength}`, sch.maxLength !== undefined && `maxLength ${sch.maxLength}`,
            sch.pattern && `pattern ${sch.pattern}`, sch.format && `format ${sch.format}`,
            sch.enum && `enum ${sch.enum.map(fmt).join(" ")}`,
          ].filter(Boolean).join(" · ");
          add({
            name: `Tool: ${t.name} · ${row.path} (${row.type}${row.required ? ", required" : ""})`,
            icon: "⚒", hint: "tool parameter",
            sub: facts.slice(0, 180),
            run: () => openTool(t.name, { ...exampleArgs(t.name),
              [row.path.split(/[.[]/)[0]]: sch.default ?? sch.enum?.[0] ?? exampleArgs(t.name)[row.path.split(/[.[]/)[0]] }),
          }, `${base} parameter property ${row.path} ${facts}`);
          for (const value of sch.enum ?? []) {
            add({
              name: `Tool: ${t.name} · ${row.path} = ${fmt(value)}`, icon: "⚒", hint: "tool value",
              sub: "enum value (opens run box with it set)",
              run: () => openTool(t.name, { ...exampleArgs(t.name), [row.path.split(/[.[]/)[0]]: value }),
            }, `${base} parameter ${row.path} enum value ${fmt(value)}`);
          }
          if (sch.default !== undefined) {
            add({
              name: `Tool: ${t.name} · ${row.path} default = ${fmt(sch.default)}`, icon: "⚒", hint: "tool value",
              sub: "schema default (opens run box with it set)",
              run: () => openTool(t.name, { ...exampleArgs(t.name), [row.path.split(/[.[]/)[0]]: sch.default }),
            }, `${base} parameter ${row.path} default value ${fmt(sch.default)}`);
          }
        }
        // Example argument values.
        for (const [key, value] of Object.entries(exampleArgs(t.name))) {
          add({
            name: `Tool: ${t.name} · example ${key} = ${shown(key, value)}`, icon: "⚒", hint: "tool example",
            sub: "example argument (opens run box)",
            run: () => openTool(t.name, exampleArgs(t.name)),
          }, `${base} example argument ${key} ${shown(key, value)}`);
        }
      }
      // Tool plane totals/agent configuration.
      for (const [label, obj] of [["totals", typeof toolTotals !== "undefined" ? toolTotals : {}],
        ["agent", typeof toolAgent !== "undefined" ? toolAgent : {}]]) {
        for (const [prop, value] of Object.entries(obj ?? {})) {
          add({
            name: `Tools: ${label}.${prop} = ${fmt(value)}`, icon: "⚒", hint: "tool plane",
            sub: `tool plane ${label}`,
            run: copyValue(`tools.${label}.${prop}`, value),
          }, `tool plane ${label} ${prop} ${fmt(value)}`);
        }
      }
      add({
        name: `Tools: plane ${typeof toolEnabled !== "undefined" && toolEnabled ? "enabled" : "disabled"} — open Tools`,
        icon: "⚒", hint: "tool plane", sub: `${tools.length} tools loaded`,
        run: () => go("tools"),
      }, `tool plane enabled disabled ${tools.length} tools`);
    });
  }

  globalThis.konoPaletteSources = { settings: settingsItems, tools: toolItems };
})();
