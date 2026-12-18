function wspTestAgent(timing = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = (v) => { try { return typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v) ?? String(v); } catch { return String(v); } };
  const eq = (a, b) => {
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && eq(a[k], b[k]));
  };
  // ---- unit-test API ----
  const tests = [];
  let prefix = "";
  window.test = window.it = (name, fn) => tests.push({ name: prefix + name, fn });
  window.describe = (name, fn) => { const p = prefix; prefix = p + name + " › "; try { fn(); } finally { prefix = p; } };
  window.assert = (c, msg) => { if (!c) throw new Error(msg || "assertion failed"); };
  const matchers = {
    toBe: (v, e) => [Object.is(v, e), `expected ${fmt(v)} to be ${fmt(e)}`],
    toEqual: (v, e) => [eq(v, e), `expected ${fmt(v)} to equal ${fmt(e)}`],
    toBeTruthy: (v) => [Boolean(v), `expected ${fmt(v)} to be truthy`],
    toBeFalsy: (v) => [!v, `expected ${fmt(v)} to be falsy`],
    toBeNull: (v) => [v === null, `expected ${fmt(v)} to be null`],
    toBeDefined: (v) => [v !== undefined, "expected a defined value"],
    toBeUndefined: (v) => [v === undefined, `expected ${fmt(v)} to be undefined`],
    toContain: (v, e) => [v != null && typeof v.includes === "function" && v.includes(e), `expected ${fmt(v)} to contain ${fmt(e)}`],
    toHaveLength: (v, n) => [v != null && v.length === n, `expected length ${n}, got ${v?.length}`],
    toMatch: (v, re) => [new RegExp(re).test(String(v)), `expected ${fmt(v)} to match ${re}`],
    toBeGreaterThan: (v, n) => [v > n, `expected ${fmt(v)} > ${n}`],
    toBeGreaterThanOrEqual: (v, n) => [v >= n, `expected ${fmt(v)} >= ${n}`],
    toBeLessThan: (v, n) => [v < n, `expected ${fmt(v)} < ${n}`],
    toBeLessThanOrEqual: (v, n) => [v <= n, `expected ${fmt(v)} <= ${n}`],
    toContainEqual: (v, e) => [Array.isArray(v) && v.some((x) => eq(x, e)), `expected ${fmt(v)} to contain an item equal to ${fmt(e)}`],
    toHaveProperty: (v, k) => [v != null && Object.prototype.hasOwnProperty.call(Object(v), String(k)), `expected ${fmt(v)} to have own property ${fmt(k)}`],
    toBeInstanceOf: (v, C) => [typeof C === "function" && v instanceof C, `expected ${fmt(v)} to be an instance of ${fmt(C && C.name)}`],
    toBeFinite: (v) => [Number.isFinite(v), `expected ${fmt(v)} to be a finite number`],
    toBeNaN: (v) => [Number.isNaN(v), `expected ${fmt(v)} to be NaN`],
    toBeCloseTo: (v, n, d = 2) => [Math.abs(v - n) < 10 ** -d / 2, `expected ${fmt(v)} ≈ ${n}`],
    toThrow: (fn, m) => { try { fn(); } catch (e) { return [!m || String(e && e.message).includes(m), `expected the error to mention ${fmt(m)}, got ${fmt(e && e.message)}`]; } return [false, "expected the function to throw"]; },
  };
  window.expect = (v) => {
    const build = (neg) => Object.fromEntries(Object.entries(matchers).map(([k, f]) => [k, (...a) => { const [pass, msg] = f(v, ...a); if (pass === neg) throw new Error(neg ? "not: " + msg : msg); }]));
    return Object.assign(build(false), { not: build(true) });
  };
  async function runUnit() {
    const out = [];
    for (const t of tests) {
      const t0 = performance.now();
      try {
        await Promise.race([Promise.resolve().then(t.fn), sleep(timing.unit ?? 5000).then(() => { throw new Error(`timed out after ${timing.unit ?? 5000} ms`); })]);
        out.push({ name: t.name, ok: true, ms: Math.round(performance.now() - t0) });
      } catch (e) {
        out.push({ name: t.name, ok: false, ms: Math.round(performance.now() - t0), message: String((e && e.message) || e).slice(0, 600) });
      }
    }
    return { tests: out, ok: out.length > 0 && out.every((t) => t.ok), ...(out.length ? {} : { failure: { message: "no test() registered — did the test file import correctly?" } }) };
  }
  // ---- UI steps ----
  const $ = (sel) => document.querySelector(sel);
  const visible = (el) => Boolean(el && el.isConnected && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length));
  const textOf = (el) => (el ? (el.innerText ?? el.textContent ?? "") : "").replace(/\s+/g, " ").trim();
  async function until(check, ms) {
    const end = performance.now() + ms;
    let last;
    for (;;) {
      try { last = await check(); if (last === true) return true; } catch (e) { last = String(e.message || e); }
      if (performance.now() >= end) throw new Error(typeof last === "string" ? last : "timed out");
      await sleep(timing.poll ?? 50);
    }
  }
  async function need(sel, ms) {
    await until(() => ($(sel) ? true : `no element matches ${sel}`), ms);
    return $(sel);
  }
  function setValue(el, v) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (set) set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const key = (el, type, k) => el.dispatchEvent(new KeyboardEvent(type, { key: k, code: k.length === 1 ? "Key" + k.toUpperCase() : k, bubbles: true, cancelable: true }));
  async function step(s, wait) {
    const ms = Number(s.timeout_ms) || wait;
    if ("click" in s || "dblclick" in s) {
      const el = await need(s.click ?? s.dblclick, ms);
      el.scrollIntoView?.({ block: "center" });
      for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup"]) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true }));
      el.click();
      if ("dblclick" in s) { el.click(); el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })); }
    } else if ("type" in s) {
      const el = await need(s.type, ms);
      el.focus?.();
      const text = String(s.text ?? "");
      if (el.isContentEditable) { el.textContent = s.clear === false ? el.textContent + text : text; el.dispatchEvent(new Event("input", { bubbles: true })); }
      else setValue(el, s.clear === false ? el.value + text : text);
    } else if ("press" in s) {
      const el = s.on ? await need(s.on, ms) : document.activeElement || document.body;
      const k = String(s.press);
      const go = key(el, "keydown", k);
      key(el, "keypress", k);
      key(el, "keyup", k);
      // Synthetic keys never submit forms; do what the browser would.
      if (go && k === "Enter" && el.form && el.tagName === "INPUT") el.form.requestSubmit();
    } else if ("select" in s) {
      const el = await need(s.select, ms);
      setValue(el, String(s.value ?? ""));
    } else if ("check" in s) {
      const el = await need(s.check, ms);
      const want = s.value !== false;
      if (el.checked !== want) el.click();
    } else if ("wait" in s) {
      await sleep(Math.min(10000, Number(s.wait) || 0));
    } else if ("wait_for" in s) {
      await until(() => (visible($(s.wait_for)) ? true : `${s.wait_for} did not become visible`), ms);
    } else if ("expect" in s) {
      const sel = s.expect;
      await until(() => {
        const all = document.querySelectorAll(sel);
        const el = all[0];
        if (s.exists === false) return all.length === 0 ? true : `expected no element for ${sel}, found ${all.length}`;
        if (typeof s.count === "number") return all.length === s.count ? true : `expected ${s.count} × ${sel}, found ${all.length}`;
        if (!el) return `no element matches ${sel}`;
        if (s.visible !== undefined && visible(el) !== Boolean(s.visible)) return `${sel} is ${visible(el) ? "visible" : "not visible"}`;
        if (s.text !== undefined && !textOf(el).includes(String(s.text))) return `${sel} text is ${fmt(textOf(el).slice(0, 200))}, expected it to contain ${fmt(s.text)}`;
        if (s.equals !== undefined && textOf(el) !== String(s.equals)) return `${sel} text is ${fmt(textOf(el).slice(0, 200))}, expected exactly ${fmt(s.equals)}`;
        if (s.value !== undefined && String(el.value) !== String(s.value)) return `${sel} value is ${fmt(el.value)}, expected ${fmt(s.value)}`;
        if (s.attributes !== undefined) for (const [name, expected] of Object.entries(s.attributes || {})) {
          const actual = el.getAttribute(name);
          const pass = typeof expected === "boolean" ? el.hasAttribute(name) === expected : expected === null ? actual === null : actual === String(expected);
          if (!pass) return `${sel} attribute ${name} is ${fmt(actual)}, expected ${fmt(expected)}`;
        }
        if (s.classes !== undefined) for (const cls of s.classes || []) {
          if (!el.classList.contains(String(cls))) return `${sel} is missing class ${fmt(cls)} (has ${fmt([...el.classList])})`;
        }
        if (s.checked !== undefined && Boolean(el.checked) !== s.checked) return `${sel}.checked is ${Boolean(el.checked)}, expected ${s.checked}`;
        if (s.disabled !== undefined && Boolean(el.disabled) !== s.disabled) return `${sel}.disabled is ${Boolean(el.disabled)}, expected ${s.disabled}`;
        return true;
      }, ms);
    } else if ("eval" in s) {
      const v = await new Function("return (" + s.eval + ")")();
      if ("equals" in s) { if (!eq(v, s.equals)) throw new Error(`eval returned ${fmt(v)}, expected ${fmt(s.equals)}`); }
      else if (v === false) throw new Error("eval returned false");
    } else throw new Error("unknown step " + fmt(s));
  }
  async function runSteps(steps) {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      try { await step(s, timing.step ?? 2000); }
      catch (e) {
        const sel = s.click ?? s.dblclick ?? s.type ?? s.on ?? s.select ?? s.check ?? s.wait_for ?? s.expect;
        const el = typeof sel === "string" ? $(sel) : null;
        return { ok: false, steps_run: i, failure: { step: i + 1, action: Object.keys(s).find((k) => k !== "timeout_ms") , message: String((e && e.message) || e).slice(0, 600), text: textOf(document.body).slice(0, 800), html: (el || document.body).outerHTML.slice(0, 1500) } };
      }
    }
    return { ok: true, steps_run: steps.length };
  }
  addEventListener("message", async (e) => {
    const d = e.data;
    if (!d || d.__wsp_test !== 1) return;
    let out;
    try { out = d.kind === "unit" ? await runUnit() : await runSteps(d.steps || []); }
    catch (err) { out = { ok: false, failure: { message: String((err && err.message) || err) } }; }
    parent.postMessage(Object.assign({ __wsp_test_result: d.id }, out), "*");
  });
}
function wspTestAgentScript() {
  const timing = {unit:(globalThis.konoTiming?.('timing_test_unit') ?? 5000),poll:(globalThis.konoTiming?.('timing_test_poll') ?? 50),step:(globalThis.konoTiming?.('timing_test_step') ?? 2000)};
  return "<scr" + "ipt>(" + wspTestAgent.toString() + ")(" + JSON.stringify(timing) + ");</scr" + "ipt>";
}

async function wspTestDoc(c, diags) {
  if (c.kind === "unit") {
    // A synthetic entry that imports every test module. Use an isolated Map so a
    // concurrent live build never sees __kono_tests__.js in its import map or FS.
    const entry = "__kono_tests__.js";
    const cache = new Map(wsp.cache);
    cache.set(entry, { sig: "", content: c.files.map((f) => `import "./${f}";`).join("\n") + "\n", binary: false, mime: "text/javascript" });
    return await wspAssemble(entry, { cache, diags });
  }
  const page = c.page || wspEntry();
  if (!page || !wsp.cache.has(page)) throw new Error(`page ${page || "(no entry point)"} is not in the workspace`);
  return await wspAssemble(page, { diags });
}
async function wspRunCase(c, id) {
  const t0 = performance.now();
  const errors = [], warnings = [];
  const diags = [];
  let doc;
  try {
    doc = sbxWrap(await wspTestDoc(c, diags));
    const t = await sbxTranspileDoc(doc);
    doc = t.doc;
    for (const e of t.errors) errors.push({ message: `transpile failed in ${e.name}: ${e.error}`.slice(0, 500), kind: "transpile" });
  } catch (e) {
    errors.push({ message: String(e.message || e).slice(0, 500), kind: "transpile" });
  }
  for (const d of diags) for (const entry of wspExpandConsole(d)) {
    const item = { level: entry.level, message: String(entry.text).slice(0, entry.kind === "shader" ? 1200 : 500), kind: entry.kind || "console", ...(entry.shaderLine ? { shaderLine: entry.shaderLine } : {}), ...(entry.loc ? { path: entry.loc.path, line: entry.loc.line || undefined, col: entry.loc.col || undefined } : {}) };
    wspDedupePush(entry.level === "error" ? errors : warnings, item, 20);
  }
  // Unparseable TS/JSX can never run the test agent: fail at once with the real
  // compiler message instead of waiting 20 s for a test-agent timeout.
  if (errors.some((e) => e.kind === "transpile")) {
    return { name: c.name, kind: c.kind, ok: false, ms: Math.round(performance.now() - t0), failure: { message: errors.find((e) => e.kind === "transpile").message }, errors: errors.slice(0, 20) };
  }
  doc = doc.replace(SBX_BRIDGE, () => SBX_BRIDGE + wspTestAgentScript());
  const fr = document.createElement("iframe");
  fr.setAttribute("sandbox", "allow-scripts allow-forms");
  fr.setAttribute("aria-hidden", "true");
  fr.tabIndex = -1;
  fr.style.cssText = "position:fixed;left:-12000px;top:0;width:1024px;height:768px;border:0;opacity:0;pointer-events:none";
  let resolveResult;
  const result = new Promise((r) => { resolveResult = r; });
  const onMsg = (e) => {
    if (e.source !== fr.contentWindow || !e.data) return;
    const d = e.data;
    if (d.__wsp_test_result === id) { resolveResult(d); return; }
    if (d.__sbx === 1 && (d.level === "error" || d.level === "warn")) {
      for (const entry of wspExpandConsole(d)) {
        const loc = wspLocate(entry);
        const item = { level: entry.level, message: String(entry.text).slice(0, entry.kind === "shader" ? 1200 : 500), kind: entry.kind || "console", count: entry.count || 1, ...(entry.shaderLine ? { shaderLine: entry.shaderLine } : {}), ...(loc ? { path: loc.path, line: loc.line || undefined, col: loc.col || undefined } : {}) };
        wspDedupePush(entry.level === "error" ? errors : warnings, item, 20);
      }
    }
  };
  addEventListener("message", onMsg);
  try {
    const loaded = new Promise((r) => fr.addEventListener("load", r, { once: true }));
    fr.srcdoc = doc;
    document.body.appendChild(fr);
    await Promise.race([loaded, new Promise((r) => setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_1') ?? 10000)))]);
    await new Promise((r) => setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_2') ?? 400))); // first render and effects settle
    fr.contentWindow.postMessage({ __wsp_test: 1, id, kind: c.kind, steps: c.steps }, "*");
    const out = await Promise.race([result, new Promise((r) => setTimeout(() => r({ ok: false, failure: { message: "the test did not finish before the configured result deadline (a step hung, or the page never loaded the test agent)" } }), (globalThis.konoTiming?.('timing_workspace_runner_3') ?? 20000)))]);
    await new Promise((r) => setTimeout(r, (globalThis.konoTiming?.('timing_workspace_runner_4') ?? 150))); // let errors raised by the last step arrive
    const fatal = errors.filter((e) => e.kind === "exception" || e.kind === "rejection" || e.kind === "resource" || e.kind === "transpile");
    const ok = Boolean(out.ok) && fatal.length === 0;
    const failure = out.failure ?? (fatal.length ? { message: "uncaught error while testing: " + fatal[0].message } : undefined);
    return { name: c.name, kind: c.kind, ok, ms: Math.round(performance.now() - t0), ...(out.steps_run !== undefined ? { steps_run: out.steps_run, steps: c.steps.length } : {}), ...(failure ? { failure } : {}), ...(out.tests ? { tests: out.tests } : {}), ...(errors.length ? { errors: errors.map(({ _key, level, ...rest }) => rest) } : {}), ...(warnings.length ? { warnings: warnings.slice(0, 5).map(({ _key, level, ...rest }) => rest) } : {}) };
  } finally {
    removeEventListener("message", onMsg);
    fr.remove();
  }
}
async function wspRunJob(job) {
  await wsRefresh(true, { ifChanged: true }); // a queued job does not change the files: skip the full listing when the sig matches
  const live = wsFiles.filter((f) => !/(^|\/)\.gitkeep$/.test(f.path));
  await wspFetch(live.filter((f) => wsp.cache.get(f.path)?.sig !== wspSig(f)));
  const results = [];
  for (const [i, c] of job.cases.entries()) {
    try { results.push(await wspRunCase(c, `${job.id}:${i}`)); }
    catch (e) { results.push({ name: c.name, kind: c.kind, ok: false, failure: { message: e.message } }); }
  }
  const failed = results.filter((r) => !r.ok);
  wspLog({
    level: failed.length ? "error" : "info",
    static: true,
    kind: "test",
    sig: job.sig,
    test: failed.map((r) => ({ name: r.name, message: r.failure?.message ?? "failed", step: r.failure?.step, action: r.failure?.action })),
    text: `[test] ${results.length - failed.length}/${results.length} case${results.length === 1 ? "" : "s"} passed${failed.length ? " — " + failed.map((r) => `${r.name}: ${r.failure?.message ?? "failed"}`).join(" · ").slice(0, 400) : ""}`,
  });
  return { results };
}
async function wspRunnerTick(force = false) {
  if (wsp.jobBusy || document.hidden || !(chatCtl || wsp.open)) return;
  if (!force && Date.now() < (wsp.nextTakeAt || 0)) return;
  wsp.jobBusy = true;
  try {
    let taken;
    try { taken = (await wsExec("app_runner", { op: "take", wait_ms: (globalThis.konoTiming?.('timing_runner_wait') ?? 25000) })) ?? {}; wsp.runnerOk = true; }
    catch (e) { if (/40[13]|admin/i.test(e.message)) wsp.runnerOk = false; throw e; }
    if (taken.job) {
      let result;
      try { result = await wspRunJob(taken.job); } catch (e) { result = { error: e.message }; }
      await wsExec("app_runner", { op: "done", id: taken.job.id, result });
      wsp.nextTakeAt = 0; // jobs may queue back-to-back: take again right away
    } else if (taken.probe) {
      // app_debug / buildGate asked for a run of the current files, even with the preview hidden.
      try { await wspProbe({ force: true, page: taken.probe.page }); } catch { /* build errors are logged and reported by wspBuildOnce */ }
      wsp.nextTakeAt = 0;
    } else {
      wsp.nextTakeAt = Date.now() + 10000; // idle gap: ~1.7 takes/min with the 25s hold
    }
  } catch { wsp.nextTakeAt = Date.now() + (globalThis.konoTiming?.('timing_runner_backoff') ?? 15000); /* router unreachable or not admin: back off */ }
  finally { wsp.jobBusy = false; }
}
setInterval(wspRunnerTick, (globalThis.konoTiming?.('timing_workspace_runner_5') ?? 900));
setTimeout(() => wspRunnerTick(true), (globalThis.konoTiming?.('timing_workspace_runner_6') ?? 1500));

function wspLog(d) {
  if (d.kind === "visual" && d.visual) {
    if (wsp.run) { wsp.run.visual = d.visual; wspReportSoon(); }
    return;
  }
  if (d.kind === "test" && wsp.run && (!d.sig || !wsp.run.sig || d.sig === wsp.run.sig)) {
    if (Array.isArray(d.test)) wsp.run.tests = d.test;
    else if (d.test && typeof d.test === "object") wsp.run.tests = [{ ...d.test, message: d.test.message || String(d.text || "test failed") }];
  }
  const body = $("#wsp-con-b");
  wsp.conRows ||= new Map();
  let added = false;
  for (const entry of wspExpandConsole(d)) {
    const loc = wspLocate(entry);
    wspRecord(entry, loc);
    const key = wspConsoleKey(entry, loc);
    const delta = Math.max(1, Number(entry.count) || 1);
    const prev = wsp.conRows.get(key);
    if (prev?.row?.isConnected) {
      prev.count += delta;
      prev.badge.textContent = ` ×${prev.count}`;
      prev.badge.hidden = false;
      continue; // duplicate: counted on the existing row, no new row/count/timer
    }
    if (wsp.conRows.size >= 500 && body.firstChild) {
      wsp.conRows.delete(body.firstChild.dataset?.key);
      body.firstChild.remove();
    }
    wsp.logs++;
    if (entry.level === "error" && !entry.noFix) wsp.errs++; // noFix rows (router/network) never trigger auto-fix
    if (entry.level === "warn") wsp.warns++;
    const row = document.createElement("div");
    row.className = "cl " + (entry.level || "log");
    row.dataset.key = key;
    if (Array.isArray(entry.values) && entry.values.length && typeof conValuesEl === "function") row.appendChild(conValuesEl(entry.values));
    else if (entry.kind === "shader") row.textContent = String(entry.text).replace(/^Shader (error|warning) \(line \d+\):\s*/i, "");
    else row.textContent = entry.text;
    const badge = document.createElement("span");
    badge.className = "cl-count";
    badge.hidden = delta <= 1;
    badge.textContent = ` ×${delta}`;
    row.appendChild(badge);
    wsp.conRows.set(key, { row, badge, count: delta });
    if (loc && entry.shaderFmt) {
      // The row already starts with `file(line):` — the whole row opens the file instead of a duplicate link.
      row.classList.add("cl-goto");
      row.title = "Open in the editor";
      row.addEventListener("click", (e) => { if (!window.getSelection()?.toString()) { e.stopPropagation(); wspGoto(loc); } });
    } else if (loc) {
      const a = document.createElement("button");
      a.className = "cl-loc"; a.type = "button";
      a.textContent = wspLocText(loc);
      a.title = "Open in the editor";
      a.addEventListener("click", (e) => { e.stopPropagation(); wspGoto(loc); });
      row.prepend(a);
    } else if (entry.line) row.insertBefore(document.createTextNode(`  :${entry.line}${entry.col ? ":" + entry.col : ""}`), badge);
    if (entry.stack && !entry.static) {
      const st = document.createElement("span");
      st.className = "st";
      st.textContent = String(entry.stack).split("\n").filter((l) => /\bat\b|@/.test(l)).slice(0, 4).join("\n").replace(/data:text\/javascript;base64,[\w+/=]+/g, "module")
        .replace(new RegExp(WSP_LOC.source, "g"), (all, off, p, l, c) => `${decodeURIComponent(p)}:${Number(l) + (off ? Number(off) - 1 : 0)}${c ? ":" + c : ""}`);
      if (st.textContent) row.appendChild(st);
    }
    const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 30;
    body.appendChild(row);
    if (stick) body.scrollTop = body.scrollHeight;
    added = true;
    if (entry.level === "error") { if (wspIsMobile()) globalThis.wspKit?.onError?.(); else wspConOpen(true); }
  }
  if (added) wspConBadge();
}
$("#wsp-con-h").addEventListener("click", (e) => {
  if (e.target.closest("#wsp-con-clr")) { wspConClear(); return; }
  if (e.target.closest("#wsp-con-fix")) { wspFix(); return; }
  if (wspIsMobile()) { globalThis.wspKit?.tab?.(wsp.mtab === "console" ? (wsp.editing ? "code" : "preview") : "console"); return; }
  wspConOpen($("#wsp-con-b").hidden);
});
window.addEventListener("message", (e) => {
  const fr = $("#wsp-frame");
  if (!fr || e.source !== fr.contentWindow) return;
  const d = e.data;
  if (!d) return;
  if (d.__sbx === 1) wspLog(d);
  else if (d.__wsp === "ls" && d.data && typeof d.data === "object") {
    if (!store.set("wsp.ls", d.data)) {
      // localStorage quota/security failures used to be swallowed; the preview
      // kept data only in its current iframe and lost it on the next rebuild.
      const now = Date.now();
      if (now - (wsp.lsSaveWarnAt || 0) > 30_000) {
        wsp.lsSaveWarnAt = now;
        toast("Preview data could not be saved in this browser (storage quota or permission denied). Export/copy the data before rebuilding.", true);
      }
    }
  }
  else if (d.__wsp === "nav" && typeof d.path === "string" && wsp.cache.has(d.path)) { wsp.page = d.path; wspBuild(); }
  else if (d.__wsp === "eval_result" || d.__wsp === "inspect_hit") globalThis.wspKit?.onFrameMessage?.(d);
});

