// Trace detail pane: rendering for expanded rows — the rehoused
// inspector (spans, timings, waterfall/latency tabs), live tail
// reconciliation, and the open/toggle/load entry points.
// Split out of ui/traces.js to stay under the 24 KB cohesive ceiling;
// loaded right after it. Classic script: called at render/click time
// by ui/traces.js callers and the dashboard, so load order against the
// list slice only matters for the bundle markers, not for evaluation.
// ---- detail pane, rehoused inside expanded rows ----
function traceIo(id) {
  const t = traces.get(id);
  for (const sp of t?.values() ?? []) if (sp.io) return sp.io;
  return null;
}
function trEntries() {
  const out = [];
  for (const [id, t] of traces) {
    const meta = trMeta.get(id);
    out.push({ id, session: meta?.session ?? null, runId: meta?.runId ?? null, newestUser: meta?.newestUser ?? null, start: rootOf(t)?.start ?? 0, seq: trSeqOfId.get(id) ?? 0, spans: t });
  }
  return out;
}
function trEl(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}
function trGroupHtml(g) {
  const head = g.session
    ? `<span class="tr-group-label">Conversation · ${esc(g.label)}…</span><span class="tr-group-desc">${esc(g.descriptor || trTrunc(g.newestUser || "no user message yet"))}</span><span class="tr-group-meta">${esc(g.meta ?? "")}</span>`
    : `<span class="tr-group-label">${esc(g.label)}</span><span class="tr-group-desc">${esc(g.descriptor ?? "")}</span><span class="tr-group-meta">${esc(g.meta ?? "")}</span>`;
  return `<section class="tr-group" data-tr-groupwrap="${esc(g.key)}" data-state="open"><button type="button" class="tr-group-btn kono-collapse-btn" data-tr-group-toggle="${esc(g.key)}" data-state="open" aria-expanded="true"><span class="tr-chev kono-collapse-chev" aria-hidden="true">▸</span>${head}</button><div class="tr-turns"></div></section>`;
}
function trTurnHtml(t, groupKey) {
  const turnKey = `turn:${groupKey}:${t.key}`;
  const open = trOpenGet(trOpen, turnKey);
  const userBtn = t.userRow ? trRowHtml({ ...t.userRow, key: turnKey }, open).replace('data-tr-row=', 'data-tr-turn="1" data-tr-row=') : "";
  return `<div class="tr-turn" data-tr-turnwrap="${esc(turnKey)}" data-state="${open ? "open" : "closed"}">${userBtn}<div class="tr-rows"></div></div>`;
}
function trRowWrapHtml(row) {
  const open = trOpenGet(trOpen, row.key);
  return `<div class="tr-row" data-tr-rowwrap="${esc(row.key)}" data-tr-trace="${esc(row.traceId ?? "")}">${trRowHtml(row, open)}<div class="tr-body kono-collapse-body" ${open ? "" : "hidden"}></div></div>`;
}
function trUpdateGroupHead(sec, g) {
  const btn = sec.querySelector("[data-tr-group-toggle]");
  const open = trGroupOpen.get(g.key) !== false;
  sec.dataset.state = open ? "open" : "closed";
  btn.dataset.state = open ? "open" : "closed";
  btn.setAttribute("aria-expanded", String(open));
  const meta = sec.querySelector(".tr-group-meta");
  if (meta) meta.textContent = g.meta ?? "";
  const desc = sec.querySelector(".tr-group-desc");
  if (desc) desc.textContent = g.descriptor ?? "";
}
function trUpdateRowButton(wrap, row) {
  const btn = wrap.querySelector("[data-tr-row]");
  const open = trOpenGet(trOpen, row.key);
  const wasTurn = btn.hasAttribute("data-tr-turn");
  const fresh = trEl(trRowHtml(row, open));
  if (wasTurn) fresh.setAttribute("data-tr-turn", "1");
  btn.replaceWith(fresh);
  const body = wrap.querySelector(".tr-body");
  if (!body) return;
  if (open && !body.hasChildNodes()) trRenderRowInspector(row.key);
  else if (!open) body.hidden = true;
}
function trReconcileTurns(sec, g) {
  const host = sec.querySelector(".tr-turns");
  const prefix = `turn:${g.key}:`;
  const want = new Map(g.turns.map((t) => [`turn:${g.key}:${t.key}`, t]));
  for (const [key, el] of [...trTurnEls]) {
    if (key.startsWith(prefix) && !want.has(key)) { el.remove(); trTurnEls.delete(key); }
  }
  let prev = null;
  for (const t of g.turns) {
    const turnKey = `turn:${g.key}:${t.key}`;
    let el = trTurnEls.get(turnKey);
    if (!el) { el = trEl(trTurnHtml(t, g.key)); trTurnEls.set(turnKey, el); }
    else {
      const open = trOpenGet(trOpen, turnKey);
      el.dataset.state = open ? "open" : "closed";
      if (t.userRow) trUpdateRowButton(el, { ...t.userRow, key: turnKey });
    }
    host.insertBefore(el, prev ? prev.nextSibling : host.firstChild);
    trReconcileRows(el, t);
    prev = el;
  }
}
function trReconcileRows(turnEl, t) {
  const host = turnEl.querySelector(".tr-rows");
  const want = new Map(t.rows.map((r) => [r.key, r]));
  for (const [key, el] of [...trRowEls]) {
    if (host.contains(el) && !want.has(key)) { el.remove(); trRowEls.delete(key); }
  }
  let prev = null;
  for (const r of t.rows) {
    let el = trRowEls.get(r.key);
    const isNew = !el;
    if (isNew) { el = trEl(trRowWrapHtml(r)); trRowEls.set(r.key, el); }
    else trUpdateRowButton(el, r);
    host.insertBefore(el, prev ? prev.nextSibling : host.firstChild);
    if (isNew && trOpenGet(trOpen, r.key)) trRenderRowInspector(r.key);
    prev = el;
  }
}
let trRenderLimit = 40; // incremental render: newest groups first, "show more" grows it
function trRenderList(groups, totalGroups = groups.length) {
  const list = $("#tlist");
  const before = { scrollTop: list.scrollTop, scrollHeight: list.scrollHeight, clientHeight: list.clientHeight };
  const activeKey = document.activeElement?.dataset?.trRow ?? null;
  for (const [key, el] of [...trGroupEls]) {
    if (!groups.some((g) => g.key === key) || !list.contains(el)) { el.remove(); trGroupEls.delete(key); }
  }
  let prev = null;
  for (const g of groups) {
    let sec = trGroupEls.get(g.key);
    if (!sec) { sec = trEl(trGroupHtml(g)); trGroupEls.set(g.key, sec); }
    else trUpdateGroupHead(sec, g);
    list.insertBefore(sec, prev ? prev.nextSibling : list.firstChild);
    trReconcileTurns(sec, g);
    prev = sec;
  }
  if (!groups.length) {
    list.innerHTML = `<div class="trace-list-empty"><strong>${traces.size ? "No matching traces" : "No traces yet"}</strong><span>${traces.size ? "Try a different filter or turn off Errors only." : "Load recent traces or start live capture to follow new requests."}</span></div>`;
  } else {
    list.querySelector(".trace-list-empty")?.remove();
  }
  let more = list.querySelector("[data-tr-more]");
  if (totalGroups > groups.length) {
    if (!more) { more = trEl(`<button type="button" class="tr-more" data-tr-more="1"></button>`); }
    more.textContent = `Show more conversations (${groups.length} of ${totalGroups} shown)`;
    list.appendChild(more);
  } else more?.remove();
  const afterHeight = list.scrollHeight;
  list.scrollTop = trScrollAdjust({ ...before, afterHeight });
  if (activeKey) list.querySelector(`[data-tr-row="${CSS.escape(activeKey)}"]`)?.focus({ preventScroll: true });
}
function renderTraces() {
  tdirty = false;
  const q = $("#trfilter").value.trim().toLowerCase(), errOnly = $("#terr").checked;
  const type = $("#trtype")?.value ?? "";
  const grouped = trGroupTraces(trEntries());
  const key = trStructureKey(grouped, q, errOnly, type, trRenderLimit);
  const filtered = trFilterGroups(grouped, q, errOnly, type);
  const c = trCounts(filtered.groups);
  $("#tcount").textContent = `${c.conversations} conv · ${c.turns} turns · ${c.tools} tools · ${c.errors} errors · ${filtered.visibleRows} rows`;
  trLastGroups = grouped;
  if (key === trLastStructureKey && trLastGroups) {
    // Span-only updates: patch rows in place, never a wholesale rebuild.
    trPatchRows(filtered.groups);
    return;
  }
  trLastStructureKey = key;
  trRenderList(filtered.groups.slice(0, trRenderLimit), filtered.groups.length);
}
function trPatchRows(groups) {
  // Incremental DOM update keyed by trace/message id: durations, descriptors
  // and error marks refresh in place; no rows are created or destroyed here.
  const byKey = new Map();
  for (const g of groups) for (const t of g.turns) {
    if (t.userRow) byKey.set(`turn:${g.key}:${t.key}`, { ...t.userRow, key: `turn:${g.key}:${t.key}` });
    for (const r of t.rows) byKey.set(r.key, r);
  }
  for (const [key, row] of byKey) {
    const wrap = trRowEls.get(key) ?? trTurnEls.get(key);
    if (!wrap) continue;
    const btn = wrap.querySelector?.("[data-tr-row]") ?? wrap;
    if (!btn) continue;
    const desc = btn.querySelector(".tr-desc");
    if (desc && desc.textContent !== row.descriptor) desc.innerHTML = trDescHtml(row);
    const meta = btn.querySelector(".tr-row-meta");
    if (meta && meta.textContent !== (row.meta ?? "")) meta.textContent = row.meta ?? "";
    const dur = btn.querySelector(".tr-dur");
    if (dur && dur.textContent !== (row.durLabel ?? "")) dur.textContent = row.durLabel ?? "";
    let err = btn.querySelector(".tr-err");
    if (row.error && !err) { const b = document.createElement("span"); b.className = "tr-err"; b.title = "error in this trace"; b.textContent = "✗"; btn.insertBefore(b, dur ?? null); }
    else if (!row.error && err) err.remove();
  }
  const openRow = [...trOpen.keys()].find((k) => trRowEls.has(k));
  if (openRow) {
    // Refresh the open inspector's cheap tabs in place; flame/latency keep
    // their zoom and tab state and re-render only on an explicit action.
    const st = trRowState.get(openRow);
    if (st && st.tab !== "flame" && st.tab !== "latency") trRenderRowInspector(openRow);
  }
}
const trFetching = new Set();
function trEnsureDetail(traceId) {
  if (trFetching.has(traceId) || traceIo(traceId)) return;
  trFetching.add(traceId);
  req("/v1/traces/" + traceId, { admin: true }).then((full) => {
    for (const sp of full.spans ?? []) upsert(traceId, sp);
    renderTraces();
  }).catch(() => {}).finally(() => trFetching.delete(traceId));
}
function trRowStateFor(rowKey) {
  let st = trRowState.get(rowKey);
  if (!st) { st = { tab: "request", span: null, focusId: null }; trRowState.set(rowKey, st); }
  return st;
}
function trRenderRowInspector(rowKey, force = false) {
  const wrap = trRowEls.get(rowKey);
  if (!wrap) return;
  const body = wrap.querySelector(".tr-body");
  const traceId = wrap.dataset.trTrace;
  const t = traces.get(traceId);
  const st = trRowStateFor(rowKey);
  body.hidden = false;
  // Focus restore (mirrors trRenderList): the rebuild below replaces
  // .tr-body wholesale via innerHTML, destroying the focused tab button.
  // Remember which tab had focus and put it back afterwards, so a keyboard
  // user keeps their place on every tab switch. Scoped to this row's body
  // so a tab focused in another row's inspector is never stolen.
  const focusedTab = body.contains(document.activeElement) ? document.activeElement?.dataset?.trTab ?? null : null;
  const rowRec = trLastGroups ? [...trLastGroups.groups, trLastGroups.other]
    .flatMap((g) => g.turns).flatMap((tn) => [...(tn.userRow ? [tn.userRow] : []), ...tn.rows])
    .find((r2) => r2.key === rowKey) : null;
  if (rowRec?.spanId && !st.span) st.span = rowRec.spanId;
  const r = t && rootOf(t);
  const meta = t ? `${traceId.slice(0, 12)}… · ${r ? ms((r.end ?? Date.now()) - r.start) : ""} · ${t.size} spans` : "";
  const tabs = ["request", "response", "spans", "flame", "latency"];
  const detailTitle = rowRec?.type === "thinking" ? "Thinking — full text"
    : rowRec?.type === "tool" ? "Notes" : rowRec?.type === "error" ? "Error span — full record"
    : rowRec?.type === "event" ? "Event — full record" : rowRec?.type === "assistant" ? "Assistant — full text"
    : rowRec?.type === "user" ? "User message — full text" : "Full record";
  const detailHtml = rowRec?.detail
    ? `<div class="tr-detail"><div class="tr-detail-title">${esc(detailTitle)}</div><pre>${esc(rowRec.detail)}</pre></div>` : "";
  body.innerHTML = `${detailHtml}<div class="tr-tabs" role="tablist" aria-label="Trace detail">${tabs.map((tb) => `<button type="button" role="tab" data-tr-tab="${tb}" data-tr-rowkey="${esc(rowKey)}" aria-selected="${st.tab === tb}">${tb === "flame" ? "flamegraph" : tb}</button>`).join("")}<span class="tr-meta">${esc(meta)}</span></div><div class="tr-out"></div>`;
  const out = body.querySelector(".tr-out");
  if (focusedTab) {
    const tabBtn = body.querySelector(`[data-tr-tab="${CSS.escape(focusedTab)}"]`);
    if (tabBtn) tabBtn.focus({ preventScroll: true });
    else {
      // The previously focused tab is gone after the rebuild (the tab set
      // is constant today, but a future tab could be dropped) — fall back
      // to the row's header button rather than leaving focus on <body>.
      wrap.querySelector("[data-tr-row]")?.focus({ preventScroll: true });
    }
  }
  if (!t) { out.innerHTML = `<div class="dim tr-empty">Trace no longer in memory — reload traces to inspect it.</div>`; return; }
  const io = traceIo(traceId);
  const selectedSpan = st.span && t.get(st.span);
  const spanIo = selectedSpan?.io ?? null;
  const json = (text) => `<pre><code>${highlightCode(text, "json")}</code></pre>`;
  if (st.tab === "flame" && typeof renderTraceFlame === "function") { renderTraceFlame(out, t, traceId, st); return; }
  if (st.tab === "latency" && typeof renderTraceLatency === "function") {
    const scope = trScopeTraces(traceId);
    renderTraceLatency(out, t, traceId, scope);
    return;
  }
  if (st.tab === "spans") {
    out.innerHTML = `<div class="tr-wf"></div><div class="tr-span-json"></div>`;
    renderWaterfall(traceId, out.querySelector(".tr-wf"), st);
    const sel = st.span && t.get(st.span);
    out.querySelector(".tr-span-json").innerHTML = sel ? json(JSON.stringify(sel, null, 2)) : `<div class="dim tr-empty">select a span for its attributes and events</div>`;
    return;
  }
  const part = spanIo?.[st.tab] ?? io?.[st.tab];
  out.innerHTML = part ? json(part)
    : `<div class="dim tr-empty">${io ? `no ${st.tab} recorded yet${r?.end === null ? " — still running" : ""}` : "this trace carries no bodies (recorded for chat completions, image generations and tool executions); see spans"}</div>`;
}
function trScopeTraces(traceId) {
  if (!trLastGroups) return [traces.get(traceId)].filter(Boolean);
  for (const gr of [...trLastGroups.groups, trLastGroups.other]) {
    for (const t of gr.turns) {
      if (t.traceIds.includes(traceId)) return t.traceIds.map((id) => traces.get(id)).filter(Boolean);
    }
  }
  return [traces.get(traceId)].filter(Boolean);
}
function trRerenderOpenInspectors() {
  for (const key of [...trOpen.keys()]) if (trRowEls.has(key)) trRenderRowInspector(key, true);
}
// renderTraceDetail is the shared re-render hook for the viz slice
// (tab switches, flame reset, theme changes): it refreshes every open
// row inspector in place.
function renderTraceDetail(force = false) { trRerenderOpenInspectors(); }
function trToggleRow(rowKey, traceId) {
  const open = !trOpenGet(trOpen, rowKey);
  trOpenSet(trOpen, rowKey, open);
  const wrap = trRowEls.get(rowKey);
  if (wrap) {
    const btn = wrap.querySelector("[data-tr-row]");
    btn.dataset.state = open ? "open" : "closed";
    btn.setAttribute("aria-expanded", String(open));
    const body = wrap.querySelector(".tr-body");
    if (open) { trEnsureDetail(traceId); trRenderRowInspector(rowKey); }
    else body.hidden = true;
  }
}
function trToggleTurn(turnKey) {
  const open = !trOpenGet(trOpen, turnKey);
  trOpenSet(trOpen, turnKey, open);
  const el = trTurnEls.get(turnKey);
  if (el) {
    el.dataset.state = open ? "open" : "closed";
    const btn = el.querySelector("[data-tr-turn]");
    if (btn) { btn.dataset.state = open ? "open" : "closed"; btn.setAttribute("aria-expanded", String(open)); }
    if (open) {
      const first = el.querySelector(".tr-rows [data-tr-row]");
      const traceId = first?.dataset?.trTrace;
      if (traceId) trEnsureDetail(traceId);
    }
  }
}
function renderWaterfall(id, host, st) {
  const t = traces.get(id); if (!t || !host) return;
  const allSpans = [...t.values()];
  const crit = typeof vdagCriticalPath === "function" ? vdagCriticalPath(allSpans) : new Set();
  const critSet = new Set(allSpans.filter((s) => crit.has(s.id)).map((s) => s.id));
  const keep = typeof tvCritOnly !== "undefined" && tvCritOnly ? (s) => critSet.has(s.id) : () => true;
  const spans = allSpans.filter(keep), root = spans.includes(rootOf(t)) ? rootOf(t) : undefined;
  const t0 = Math.min(...spans.map((s) => s.start));
  const t1 = Math.max(t0 + 1, ...spans.map((s) => s.end ?? Date.now()), ...spans.flatMap((s) => s.events.map((e) => e.t)));
  const W = t1 - t0, kids = new Map(), visibleIds = new Set(spans.map((s) => s.id));
  for (const s of spans) { const p = s === root || !visibleIds.has(s.parent) ? null : s.parent; kids.set(p, [...(kids.get(p) ?? []), s]); }
  const order = [];
  const walk = (p, d) => { for (const s of (kids.get(p) ?? []).sort((a, b) => a.start - b.start)) { order.push([s, d]); walk(s.id, d + 1); } };
  walk(root ? null : "__none__", 0);
  if (!root) for (const s of spans) if (!order.some(([x]) => x === s)) order.push([s, 0]);
  const pct = (x) => ((x - t0) / W * 100).toFixed(3) + "%";
  const bar = typeof tvWaterfallBar === "function" ? tvWaterfallBar(id, allSpans, critSet) : "";
  const spanId = st?.span ?? null;
  host.innerHTML = bar + `<div class="ax"><div class="l">${esc(id)}</div><div><span>0</span><span>${ms(W / 2)}</span><span>${ms(W)}</span></div></div>` +
    order.map(([s, d]) => {
      const label = s.name === "attempt" ? (s.attrs.tuple ?? s.attrs.backend ?? "") : s.name === "tier" ? `${s.attrs.tier} ${s.attrs.label}` : s.name;
      const tip = Object.entries(s.attrs).map(([k, v]) => `${k}=${v}`).join("\n");
      const dur = (s.end ?? Date.now()) - s.start;
      return `<div class="r" data-sid="${s.id}" data-crit="${critSet.has(s.id) ? 1 : 0}" aria-current="${s.id === spanId}" title="${esc(tip)}"><div class="l" style="padding-left:${8 + d * 12}px"><i>${esc(s.attrs.outcome ?? (s.end === null ? "…" : ""))} ${ms(dur)}</i>${critSet.has(s.id) ? '<b class="ok" title="in latest-ending child chain; not a causal critical path">◆</b> ' : ""} ${esc(label)}</div>
        <div class="tr"><span class="b" style="left:${pct(s.start)};width:${(dur / W * 100).toFixed(3)}%;background:${spanColor(s)}"></span>${s.events.map((e) => `<span class="ev" style="left:${pct(e.t)}" title="${esc(e.name + " " + JSON.stringify(e.attrs ?? {}))}"></span>`).join("")}</div></div>`;
    }).join("");
}
async function loadTraces() {
  try {
    const j = await req("/v1/traces?limit=60", { admin: true, purpose: "load traces", expect: "data" });
    // List only: the list payload carries session + newestUser for the group
    // headers, so no eager N+1 detail fetch. Full bodies arrive lazily when
    // a group/row is first expanded (trEnsureDetail).
    for (const s of j.data) {
      trMeta.set(s.id, { session: s.session ?? s.root?.session ?? s.root?.attrs?.session ?? null, newestUser: s.newestUser ?? null });
      upsert(s.id, s.root);
    }
    renderTraces();
  } catch (e) { toast(e.message, true); }
}
async function toggleLive() {
  const btn = $("#tlive");
  if (tliveCtl) { tliveCtl.abort(); tliveCtl = null; btn.classList.remove("on"); btn.setAttribute("aria-pressed", "false"); return; }
  tliveCtl = new AbortController(); btn.classList.add("on"); btn.setAttribute("aria-pressed", "true");
  try {
    const res = await fetch(apiBase() + "/v1/traces/live", { headers: headers(true, false), signal: tliveCtl.signal });
    if (!res.ok) { const j = await res.json().catch(() => ({})); const diag = konoResponseDiag("stream live traces", "GET", "/v1/traces/live", res, { routerJson: j?.error !== undefined, code: j?.error?.code || "", routerMessage: cleanErrorText(j?.error?.message) }); const e = new Error(konoDescribeCall(diag)); e.diag = diag; throw e; }
    for await (const { data } of sse(res, tliveCtl.signal)) { if (data) { const e = JSON.parse(data); upsert(e.trace, e.span); } }
  } catch (e) { if (e.name !== "AbortError") toast(netNote(e, apiBase() + "/v1/traces/live", { purpose: "stream live traces", method: "GET", path: "/v1/traces/live" }), true); }
  if (tliveCtl) toggleLive();
}
function openTrace(id) {
  if (!id) return;
  tsel = id; go("traces");
  req("/v1/traces/" + id, { admin: true, purpose: "load trace" }).then((t) => {
    for (const s of t.spans) upsert(id, s);
    renderTraces();
    const found = trLastGroups && trFindRow(trLastGroups, id);
    if (found) {
      trGroupOpen.set(found.groupKey, true);
      trOpenSet(trOpen, found.turnKey, true);
      trOpenSet(trOpen, found.rowKey, true);
      renderTraces();
      document.querySelector(`[data-tr-row="${CSS.escape(found.rowKey)}"]`)?.scrollIntoView({ block: "center" });
      trRenderRowInspector(found.rowKey);
    }
  }).catch((e) => toast(creds().admin ? e.message : "traces need the admin secret (connection settings)", true));
}
$("#tlive").onclick = toggleLive;
$("#tload").onclick = loadTraces;
$("#trfilter").oninput = renderTraces;
$("#terr").onchange = renderTraces;
if ($("#trtype")) $("#trtype").onchange = () => { trRenderLimit = 40; renderTraces(); };
$("#tlist").addEventListener("click", (ev) => {
  if (ev.target.closest("[data-tr-more]")) { trRenderLimit += 40; trLastStructureKey = null; renderTraces(); return; }
  const groupBtn = ev.target.closest("[data-tr-group-toggle]");
  if (groupBtn) {
    const key = groupBtn.dataset.trGroupToggle;
    trGroupOpen.set(key, trGroupOpen.get(key) === false);
    renderTraces();
    return;
  }
  const turnBtn = ev.target.closest("[data-tr-turn]");
  if (turnBtn) { trToggleTurn(turnBtn.dataset.trRow); return; }
  const tabBtn = ev.target.closest("[data-tr-tab]");
  if (tabBtn) {
    const st = trRowStateFor(tabBtn.dataset.trRowkey);
    st.tab = tabBtn.dataset.trTab;
    trRenderRowInspector(tabBtn.dataset.trRowkey);
    return;
  }
  const gotoBtn = ev.target.closest("[data-tv-goto]");
  if (gotoBtn) {
    const wrap = gotoBtn.closest("[data-tr-rowwrap]");
    if (wrap) { const st = trRowStateFor(wrap.dataset.trRowwrap); st.tab = gotoBtn.dataset.tvGoto; trRenderRowInspector(wrap.dataset.trRowwrap); }
    return;
  }
  if (ev.target.closest("[data-tv-reset]")) {
    const wrap = ev.target.closest("[data-tr-rowwrap]");
    if (wrap) { const st = trRowStateFor(wrap.dataset.trRowwrap); st.focusId = null; trRenderRowInspector(wrap.dataset.trRowwrap); }
    return;
  }
  const spanRow = ev.target.closest("[data-sid]");
  if (spanRow) {
    const wrap = spanRow.closest("[data-tr-rowwrap]");
    if (wrap) { const st = trRowStateFor(wrap.dataset.trRowwrap); st.span = spanRow.dataset.sid; trRenderRowInspector(wrap.dataset.trRowwrap); }
    return;
  }
  const it = ev.target.closest("[data-tr-row]");
  if (it && !it.closest("[data-tr-turn]")) trToggleRow(it.dataset.trRow, it.dataset.trTrace);
});
$("#tlist").addEventListener("change", (ev) => {
  if (ev.target.classList?.contains("tv-crit-only")) {
    tvCritOnly = ev.target.checked;
    const wrap = ev.target.closest("[data-tr-rowwrap]");
    if (wrap) trRenderRowInspector(wrap.dataset.trRowwrap);
  }
});
$("#tlist").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  const btns = $$("#tlist .tr-row-btn, #tlist .tr-group-btn");
  if (!btns.length) return;
  const i = btns.indexOf(document.activeElement);
  const next = btns[Math.max(0, Math.min(btns.length - 1, i < 0 ? 0 : i + (e.key === "ArrowDown" ? 1 : -1)))];
  next?.focus();
  const row = next?.dataset?.trRow;
  if (row && next.dataset.trTrace) tsel = next.dataset.trTrace;
});
enter.traces = () => { renderTraces(); if (!traces.size && creds().admin) loadTraces(); };
cmd("toggle live traces", () => { go("traces"); toggleLive(); });
