// cohesive ceiling; loaded right after ui/chat-render-timeline.js.
// ---- incremental timeline rendering (keyed nodes, in-place updates) ----
function tlNodeKey(root) {
  // Root key wins: a work block's first keyed descendant is its
  // tool-calls group, not the entry itself.
  return root.getAttribute("data-tl-key") ?? root.querySelector("[data-tl-key]")?.getAttribute("data-tl-key");
}
function tlMarkSpan(btn) {
  if (!btn) return null;
  for (const child of btn.children ?? []) {
    if (child.tagName !== "SPAN") continue;
    const cls = child.className;
    if (cls === "tl-chev" || cls === "tl-lbl" || cls === "tl-call-dur") continue;
    return child;
  }
  return null;
}
function tlIndexPanel(el) {
  return { root: el, titleEl: el.querySelector(".tl-panel-title"), preEl: el.querySelector("pre, .tl-rich"), barEl: el.querySelector(".tl-panel-bar") };
}
/** Panel body sync: code (fenced, or a streaming file write) renders as
 *  code blocks in a .tl-rich div; plain text stays a plain <pre>. The
 *  node swaps shape in place as a fence/file arrives, scroll kept. */
function tlSetPanelBody(panel, data) {
  if (!panel?.root) return;
  const isThinking = panel.root.getAttribute?.("data-tl-panel") === "thinking";
  const rich = data.html ?? (isThinking && typeof thinkingHtml === "function"
    ? thinkingHtml(data.text)
    : typeof hasCodeFence === "function" && hasCodeFence(data.text) ? codeRichHtml(data.text) : null);
  const cur = panel.preEl;
  if (rich != null) {
    if (cur?.classList?.contains("tl-rich")) {
      if (panel._richHtml !== rich) { const keep = cur.scrollTop; cur.innerHTML = rich; panel._richHtml = rich; cur.scrollTop = keep; }
      return;
    }
    const div = document.createElement("div");
    div.className = "tl-rich" + (data.partial ? " tl-partial" : "");
    div.innerHTML = rich;
    panel._richHtml = rich;
    if (cur) { if (cur.dataset.clamp) div.dataset.clamp = cur.dataset.clamp; cur.replaceWith(div); } else panel.root.appendChild(div);
    panel.preEl = div;
    return;
  }
  panel._richHtml = null;
  if (cur?.classList?.contains("tl-rich")) {
    const pre = document.createElement("pre");
    if (cur.dataset.clamp) pre.dataset.clamp = cur.dataset.clamp;
    pre.textContent = data.text;
    cur.replaceWith(pre);
    panel.preEl = pre;
    return;
  }
  if (cur && cur.textContent !== data.text) {
    const keep = cur.scrollTop;
    cur.textContent = data.text;
    cur.scrollTop = keep;
  }
}
function tlIndexCall(root, key) {
  const node = { key, kind: "call", root, diffText: null, panels: {} };
  node.btn = root.querySelector(".tl-call-btn");
  node.body = root.querySelector(".tl-body");
  node.labelEl = node.btn ? node.btn.querySelector(".tl-lbl") : null;
  node.markEl = tlMarkSpan(node.btn);
  node.durEl = node.btn ? node.btn.querySelector(".tl-call-dur") : null;
  if (node.body) {
    for (const panel of node.body.querySelectorAll("[data-tl-panel]")) {
      node.panels[panel.getAttribute("data-tl-panel")] = tlIndexPanel(panel);
    }
  }
  return node;
}
/** Normalise the DOM key of a feature-rendered entry node to the
 *  plumbing-owned entry key. A renderer that emits a different key (the
 *  shipped tasks renderer emits bare "tasks") would otherwise make the
 *  keyed sweep drop and recreate the node on every paint, breaking node
 *  identity and manual toggles. A no-op when the renderer already agrees. */
function tlNormalizeEntryKey(root, key) {
  if (!root || typeof root.getAttribute !== "function") return;
  if (root.getAttribute("data-tl-key") && root.getAttribute("data-tl-key") !== key) root.setAttribute("data-tl-key", key);
  const btn = typeof root.querySelector === "function" ? root.querySelector("[data-tl-key]") : null;
  if (btn && btn.getAttribute("data-tl-key") !== key) btn.setAttribute("data-tl-key", key);
}
function tlIndexNode(root, key, entry) {
  const kind = entry.type;
  const node = { key, kind, root, calls: new Map() };
  if (kind === "prose" || kind === "mode") {
    node.lineEl = root.querySelector(".tl-thought-line");
    return node;
  }
  if (kind === "tasks") {
    // The tasks updater needs the row index (listEl + per-row nodes) that
    // only the tasks slice knows how to build: delegate indexing to it
    // when loaded. The plumbing owns the entry key, so the node key and
    // the DOM data-tl-key are normalised to it here.
    if (typeof tlIndexTasksNode === "function") {
      const indexed = tlIndexTasksNode(root);
      indexed.key = key;
      tlNormalizeEntryKey(root, key);
      return indexed;
    }
    tlNormalizeEntryKey(root, key);
    node.btn = root.querySelector(".tl-row-btn");
    node.body = root.querySelector(".tl-body");
    node.labelEl = node.btn ? node.btn.querySelector(".tl-lbl") : null;
    return node;
  }
  if (kind === "question") {
    // Question cards carry no toggle button; the updater works off
    // node.root. Normalise the key the same way (a no-op for the shipped
    // renderer, which already emits question:<toolCallId>). The fallback
    // row does have a button/body/label, indexed for its updater.
    tlNormalizeEntryKey(root, key);
    node.btn = root.querySelector(".tl-row-btn");
    node.body = root.querySelector(".tl-body");
    node.labelEl = node.btn ? node.btn.querySelector(".tl-lbl") : null;
    return node;
  }
  node.btn = null; // work block has no header row (thinking box removed)
  node.body = [...root.children].find((c) => c.classList?.contains("tl-body")) ?? root.querySelector(".tl-body");
  node.labelEl = node.btn ? node.btn.querySelector(".tl-lbl") : null;
  node.durEl = node.btn ? node.btn.querySelector(".tl-dur") : null;
  node.proseEl = node.body ? node.body.querySelector("[data-tl-prose]") : null;
  node.groupBtn = node.body ? node.body.querySelector(".tl-toolcalls-btn") : null;
  node.groupBody = node.body ? node.body.querySelector(".tl-toolcalls-body") : null;
  node.roundHeads = new Map();
  for (const headRoot of node.body ? [...node.body.querySelectorAll(".tl-round-head")] : []) {
    const thinkingEl = headRoot.querySelector(".tl-round-thinking");
    const panelRoot = thinkingEl?.children?.[0];
    node.roundHeads.set(headRoot.getAttribute("data-round"), {
      root: headRoot, thinkingEl, panel: panelRoot ? tlIndexPanel(panelRoot) : null,
      proseEl: headRoot.querySelector("[data-tl-prose]"),
    });
  }
  node.thinkingEl = node.body ? node.body.querySelector(".tl-round-thinking") : null;
  const thinkingPanelRoot = node.thinkingEl?.children?.[0];
  node.thinkingPanel = thinkingPanelRoot ? tlIndexPanel(thinkingPanelRoot) : null;
  const byKey = new Map((entry.rows ?? []).map((r) => [`call:${r.key}`, r]));
  for (const callRoot of node.body ? [...node.body.querySelectorAll(".tl-call")] : []) {
    const callBtn = callRoot.querySelector(".tl-call-btn");
    const callKey = callBtn ? callBtn.getAttribute("data-tl-key") : null;
    if (!callKey) continue;
    const callNode = tlIndexCall(callRoot, callKey);
    const row = byKey.get(callKey);
    if (row) {
      const info = tlEditInfoForRow(row);
      callNode.diffText = info && info.diff ? info.diff : null;
    }
    node.calls.set(callKey, callNode);
  }
  return node;
}
function tlCreateNodeFromHtml(html) {
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  return tmp.firstElementChild;
}
function tlCreateEntryNode(entry, m, ctx, isLast) {
  const root = tlCreateNodeFromHtml(tlEntryHtml(entry, m, ctx, isLast));
  return tlIndexNode(root, tlEntryKey(entry), entry);
}
function tlCreateCallNode(row, m, ctx, isFirst = false) {
  const info = tlEditInfoForRow(row);
  const root = tlCreateNodeFromHtml(tlCallHtml(row, m, ctx, info, isFirst));
  const node = tlIndexCall(root, `call:${row.key}`);
  node.diffText = info && info.diff ? info.diff : null;
  return node;
}
/** Auto open/close for rows the reader has not touched (btn._tlUser marks
 *  a manual toggle). A running entry stays open; a finished one folds
 *  unless the reader opened it — the DOM state is never forced over them. */
function tlApplyOpen(node, m, key, fallback) {
  if (!node.btn || !node.body) return;
  if (node.btn._tlUser) return;
  const want = tlIsOpen(m, key, fallback);
  const isOpen = node.btn.getAttribute("aria-expanded") === "true";
  if (want === isOpen) return;
  node.btn.setAttribute("aria-expanded", String(want));
  node.btn.setAttribute("data-state", want ? "open" : "closed");
  // Automatic folding clamps the body to its 4-line preview — the data
  // stays on screen with a fade and an expand edge, never display:none.
  node.body.dataset.clamp = want ? "off" : "on";
}
/** The round's thinking panel heads the work body, above its calls:
 *  created/updated/removed in place as the round's reasoning arrives. */
/** Each grouped round's thinking panel + interim prose head the merged
 *  block body, in round order, above the one tool-calls group: created,
 *  updated, and removed in place as reasoning arrives. Thinking text
 *  never auto-scrolls; the reader's place is kept. */
function tlUpdateRoundHeads(node, entry, ctx) {
  const body = node.body;
  if (!body) return;
  node.roundHeads ??= new Map();
  const rounds = entry.rounds ?? [{ round: entry.round, rows: entry.rows ?? [] }];
  const seen = new Set();
  let anchor = body.querySelector(".tl-toolcalls");
  for (const round of rounds) {
    const key = String(round.round ?? "turn");
    const first = round.rows?.[0];
    const data = null; // thinking box removed: no thinking panel in chat
    const interimRaw = first?.interim;
    const interim = interimRaw && ctx.cap !== 0 && !(first?.thinking &&
      (first.thinking.includes(interimRaw.slice(0, 120)) || interimRaw.includes(first.thinking.slice(0, 120))))
      ? interimRaw : null;
    if (!data && !interim) continue;
    seen.add(key);
    let head = node.roundHeads.get(key);
    if (!head) {
      const root = document.createElement("div");
      root.className = "tl-round-head";
      root.setAttribute("data-round", key);
      head = { root, thinkingEl: null, panel: null, proseEl: null };
      node.roundHeads.set(key, head);
    }
    if (head.root.parentNode !== body || head.root.nextSibling !== anchor) body.insertBefore(head.root, anchor);
    anchor = head.root.nextSibling;
    if (data) {
      if (!head.thinkingEl) {
        head.thinkingEl = document.createElement("div");
        head.thinkingEl.className = "tl-round-thinking";
        head.root.insertBefore(head.thinkingEl, head.root.firstElementChild);
      }
      if (!head.panel) {
        const panelRoot = tlCreateNodeFromHtml(tlPanelHtml("thinking", data, true));
        if (panelRoot) {
          head.thinkingEl.appendChild(panelRoot);
          head.panel = tlIndexPanel(panelRoot);
          if (data.copyKey && data.raw != null) ctx.registry?.set(data.copyKey, data.raw);
        }
      } else {
        const panel = head.panel;
        if (panel.titleEl && panel.titleEl.textContent !== data.title) panel.titleEl.textContent = data.title;
        tlSetPanelBody(panel, data);
        tlUpdateCopyButton(panel, data);
      }
    } else if (head.thinkingEl) {
      head.thinkingEl.remove(); head.thinkingEl = null; head.panel = null;
    }
    if (interim) {
      const clip = clipToolText(interim, Math.max(ctx.cap, TOOL_ARG_CHARS));
      const text = clip.text + (clip.truncated || first.interimTruncated ? " · truncated" : "");
      if (!head.proseEl) {
        head.proseEl = document.createElement("div");
        head.proseEl.className = "tl-thought-line";
        head.proseEl.setAttribute("data-tl-prose", "");
        head.root.appendChild(head.proseEl);
      }
      const proseHtml = typeof thinkingHtml === "function" ? thinkingHtml(clip.text) + (clip.truncated || first.interimTruncated ? " · truncated" : "") : null;
      if (proseHtml != null) { if (head.proseEl._html !== proseHtml) { head.proseEl.innerHTML = proseHtml; head.proseEl._html = proseHtml; } }
      else if (head.proseEl.textContent !== text) head.proseEl.textContent = text;
    } else if (head.proseEl) {
      head.proseEl.remove(); head.proseEl = null;
    }
  }
  for (const [key, head] of [...node.roundHeads]) {
    if (!seen.has(key)) { head.root.remove(); node.roundHeads.delete(key); }
  }
}
function tlUpdateWorkThinking(node, entry, ctx) { tlUpdateRoundHeads(node, entry, ctx); }
function tlUpdateInterim(_node, _entry, _ctx) { /* folded into tlUpdateRoundHeads */ }
function tlUpdateCopyButton(panel, _data) {
  // Compact layout: panels carry no Copy box; drop any stale one.
  panel.barEl?.querySelector(".tl-panel-copy")?.remove();
}
const TL_PANEL_ORDER = ["thinking", "detail", "command", "stdout", "error", "stdwarn"];
function tlUpdatePanel(node, kind, data, ctx, m = null, defOpen = false) {
  let panel = node.panels?.[kind];
  if (!data) {
    // Nothing to show (e.g. legacy row, parameters never saved): no fake box.
    if (panel) { panel.root.remove(); delete node.panels[kind]; }
    return;
  }
  if (!panel) {
    // A reader-opened panel stays open when it is (re)created; otherwise
    // sections start as small windows (user Dec 21 — only a failure's
    // reason opens with its call).
    const rowKey = typeof node.key === "string" && node.key.startsWith("call:") ? node.key.slice(5) : "";
    const open = m && rowKey ? tlIsOpen(m, `panel:${kind}:${rowKey}`, defOpen) : defOpen;
    const root = tlCreateNodeFromHtml(tlPanelHtml(kind, data, open));
    if (!root) return;
    // Insert in canonical panel order relative to the panels present.
    const later = TL_PANEL_ORDER.slice(TL_PANEL_ORDER.indexOf(kind) + 1);
    let anchor = null;
    for (const k of later) { anchor = node.body.querySelector(`[data-tl-panel="${k}"]`); if (anchor) break; }
    if (anchor) node.body.insertBefore(root, anchor);
    else node.body.appendChild(root);
    panel = node.panels[kind] = tlIndexPanel(root);
  }
  if (panel.titleEl && panel.titleEl.textContent !== data.title) panel.titleEl.textContent = data.title;
  tlSetPanelBody(panel, data);
  // Streaming arguments stay marked partial until the call finishes; the
  // command panel is the only one that ever carries partial data.
  if (panel.preEl) panel.preEl.classList.toggle("tl-partial", Boolean(data.partial));
  tlUpdateCopyButton(panel, data);
  if (data.copyKey && data.raw != null) ctx.registry?.set(data.copyKey, data.raw);
  else if (data.copyKey) ctx.registry?.delete(data.copyKey);
}
function tlUpdateCallDiff(node, row, info, ctx) {
  const body = node.body;
  if (!body) return;
  const diffEl = body.querySelector(".tl-diff");
  const noChangeEl = body.querySelector('[data-tl-panel="diff"]');
  if (info && info.kind === "nochange") {
    if (diffEl) { diffEl.remove(); node.diffText = null; }
    if (!noChangeEl) {
      const el = tlCreateNodeFromHtml(`<div class="tl-panel" data-tl-panel="diff"><div class="tl-panel-bar"><span class="tl-panel-title">DIFF</span></div><div>No change</div></div>`);
      if (el) body.insertBefore(el, body.firstElementChild);
    }
    return;
  }
  if (noChangeEl) noChangeEl.remove();
  if (!info || !info.diff) {
    if (diffEl) { diffEl.remove(); node.diffText = null; }
    ctx.registry?.delete(`${row.key}:diff`);
    return;
  }
  // The diff text is stable once a call finishes, so completed rows are
  // never rebuilt; while streaming, a changed preview rebuilds just this panel.
  if (diffEl && node.diffText === info.diff) return;
  ctx.registry?.set(`${row.key}:diff`, info.diff);
  const el = tlCreateNodeFromHtml(tlDiffPanelHtml(row, info, ctx));
  if (!el) return;
  if (diffEl) body.replaceChild(el, diffEl);
  else body.insertBefore(el, body.firstElementChild);
  node.diffText = info.diff;
}
function tlUpdateCall(node, row, m, ctx, isFirst = false) {
  const info = tlEditInfoForRow(row);
  const labelHtml = tlCallLabelHtml(row, info, ctx);
  if (node.labelEl && node.labelEl.innerHTML !== labelHtml) node.labelEl.innerHTML = labelHtml;
  const mark = tlCallMark(row);
  if (node.markEl) {
    if (node.markEl.textContent !== mark.text) node.markEl.textContent = mark.text;
    if (node.markEl.className !== mark.cls) node.markEl.className = mark.cls;
  }
  const dur = tlCallDur(row);
  if (node.durEl && node.durEl.textContent !== dur) node.durEl.textContent = dur;
  // A finished call settles into its one header line — live rows fold
  // themselves as soon as they complete, unless the reader owns the
  // toggle (clicked it) or a state was recorded (user Dec 21).
  const recordKey = typeof node.key === "string" ? node.key : `call:${row.key}`;
  const recorded = Boolean(m?._m?.tlOpen && recordKey in m._m.tlOpen);
  if (node.btn && !node.btn._tlUser && !recorded) {
    const want = row.pending === true || row.running === true;
    const isOpen = node.btn.getAttribute("aria-expanded") === "true";
    if (want !== isOpen) {
      node.btn.setAttribute("aria-expanded", String(want));
      node.btn.setAttribute("data-state", want ? "open" : "closed");
      if (node.body) node.body.dataset.clamp = want ? "off" : "on";
    }
  }
  // The blocked-action line sits between the call button and the
  // collapsible body so it stays visible without expanding the call.
  const refusal = tlRefusalFor(row);
  const blockedText = refusal ? `Blocked by ${tlModeLabels(m)}: ${refusal.reason}` : null;
  let blockedEl = node.root.querySelector("[data-tl-blocked]");
  if (blockedText) {
    if (!blockedEl) {
      blockedEl = document.createElement("div");
      blockedEl.className = "tl-thought-line";
      blockedEl.setAttribute("data-tl-blocked", "");
      node.root.insertBefore(blockedEl, node.body);
    }
    if (blockedEl.textContent !== blockedText) blockedEl.textContent = blockedText;
  } else if (blockedEl) {
    blockedEl.remove();
  }
  const streaming = ctx.live && (row.running || row.pending);
  // tl-running lives on the .tl-call div (asserted by the transcript tests)
  // AND on the call button, which is what the live-treatment CSS targets.
  node.root.classList.toggle("tl-running", streaming);
  if (node.btn) node.btn.classList.toggle("tl-running", streaming);
  tlUpdateCallDiff(node, row, info, ctx);
  // Thinking lives at the round level (hoisted above the round's calls in
  // tlUpdateWorkThinking), not inside each call row.
  tlUpdatePanel(node, "detail", tlDetailPanelData(row, ctx), ctx, m);
  tlUpdatePanel(node, "command", tlCommandPanelData(row, ctx, streaming), ctx, m);
  tlUpdatePanel(node, "stdout", tlStdoutPanelData(row, ctx), ctx, m);
  tlUpdatePanel(node, "error", tlErrorPanelData(row), ctx, m, row.ok === false || Boolean(row.error));
  tlUpdatePanel(node, "stdwarn", tlWarnPanelData(row), ctx, m);
  // Exact-ms meta line + honest legacy note, kept in sync in place.
  for (const [attr, text] of [["data-tl-meta", tlCallMetaText(row)], ["data-tl-missing", typeof toolMissingNote === "function" ? toolMissingNote(row) : ""]]) {
    let line = node.body.querySelector(`[${attr}]`);
    if (text) {
      if (!line) {
        line = document.createElement("div");
        line.className = "tl-thought-line";
        line.setAttribute(attr, "");
        if (attr === "data-tl-meta") node.body.insertBefore(line, node.body.querySelector("[data-tl-panel]"));
        else node.body.appendChild(line);
      }
      if (line.textContent !== text) line.textContent = text;
    } else if (line) line.remove();
  }
  tlApplyOpen(node, m, node.key, isFirst || row.pending === true);
}
/** Fallback in-place updates when the feature slices are absent: label
 *  textContent and per-line textContent only — the node is never rebuilt,
 *  and tlApplyOpen (called by the caller) never overrides a manual toggle. */
function tlUpdateTasksFallback(node, entry) {
  if (node.labelEl) {
    const label = tlTasksFallbackLabel(entry);
    if (node.labelEl.textContent !== label) node.labelEl.textContent = label;
  }
  const body = node.body;
  if (!body) return;
  const lines = [...body.querySelectorAll("[data-tl-task]")];
  entry.tasks.forEach((t, idx) => {
    const text = `${t.title} — ${t.status}`;
    let line = lines[idx];
    if (!line) {
      line = document.createElement("div");
      line.className = "tl-thought-line";
      line.setAttribute("data-tl-task", t.id);
      body.appendChild(line);
      lines[idx] = line;
    }
    if (line.textContent !== text) line.textContent = text;
  });
  while (lines.length > entry.tasks.length) lines.pop().remove();
}
function tlUpdateQuestionFallback(node, entry) {
  const q = entry.question;
  if (node.labelEl) {
    const label = tlQuestionFallbackLabel(entry);
    if (node.labelEl.textContent !== label) node.labelEl.textContent = label;
  }
  const body = node.body;
  if (!body) return;
  const texts = [q.text];
  if (q.options?.length) texts.push(q.options.join(" · "));
  if (q.answer != null) texts.push(`Answer: ${String(q.answer)}`);
  const lines = [...body.querySelectorAll(".tl-thought-line")];
  texts.forEach((text, idx) => {
    let line = lines[idx];
    if (!line) {
      line = document.createElement("div");
      line.className = "tl-thought-line";
      body.appendChild(line);
      lines[idx] = line;
    }
    if (line.textContent !== text) line.textContent = text;
  });
  while (lines.length > texts.length) lines.pop().remove();
}
function tlUpdateEntry(node, entry, m, ctx, isLast) {
  if (entry.type === "prose" || entry.type === "mode") {
    if (node.lineEl && node.lineEl.textContent !== entry.text) node.lineEl.textContent = entry.text;
    return;
  }
  if (entry.type === "tasks") {
    // Feature updater when its slice is loaded; the fallback only ever
    // touches textContent. Either way the node is never rebuilt and a
    // manual toggle (btn._tlUser) survives via tlApplyOpen.
    if (typeof tlUpdateTasks === "function") tlUpdateTasks(node, entry, m);
    else tlUpdateTasksFallback(node, entry);
    // Tasks + status stay visible after the turn ends too; only a
    // reader toggle folds them.
    tlApplyOpen(node, m, node.key, true);
    return;
  }
  if (entry.type === "question") {
    // The question updater reads question fields (id/text/status/answer)
    // off its second argument — it takes the question object, not the
    // timeline entry wrapper (the tasks updater, by contrast, reads
    // entry.tasks off the wrapper). Passing the wrapper would blank the
    // card text and force status open. It likewise takes the CARD element
    // as its node — its own tests call tlUpdateQuestion(card, question, m)
    // — so it receives node.root here, while the tasks updater receives
    // the indexed node (it needs listEl + the per-row index on it).
    if (typeof tlUpdateQuestion === "function") tlUpdateQuestion(node.root ?? node, entry.question, m);
    else tlUpdateQuestionFallback(node, entry);
    tlApplyOpen(node, m, node.key, ctx.live && isLast);
    return;
  }
  // Work block (thinking box removed): interim prose + tool-calls group.
  const rows = entry.rows ?? [];
  if (node.groupBtn) node.groupBtn.classList.toggle("tl-running", ctx.live && rows.some((r) => r.running || r.pending));
  tlUpdateWorkThinking(node, entry, ctx);
  tlUpdateInterim(node, entry, ctx);
  // Tool-calls group: created when the first call lands, starts
  // expanded, reader toggle (tlOpen/_tlUser) preserved.
  if (rows.length && !node.groupBody) {
    const groupKey = `toolcalls:${entry.round ?? "turn"}`;
    const groupOpen = tlIsOpen(m, groupKey, true);
    const group = tlCreateNodeFromHtml(`<div class="tl-toolcalls"><div role="button" tabindex="0" class="tl-row-btn tl-toolcalls-btn kono-collapse-btn" data-tl-key="${esc(groupKey)}" data-state="${groupOpen ? "open" : "closed"}" aria-expanded="${groupOpen}"><span class="tl-chev kono-collapse-chev" aria-hidden="true">▸</span><span class="tl-lbl">${typeof tlGroupLabelHtml === "function" ? tlGroupLabelHtml(rows, ctx) : "tool calls"}</span><span class="tl-dur">${rows.length}</span></div><div class="tl-body tl-toolcalls-body kono-collapse-body" data-clamp="${groupOpen ? "off" : "on"}"></div><div class="sec-edge" role="button" tabindex="0" aria-label="Expand section" title="Expand"></div></div>`);
    if (group) {
      node.body.appendChild(group);
      node.groupBtn = group.querySelector(".tl-toolcalls-btn");
      node.groupBody = group.querySelector(".tl-toolcalls-body");
    }
  }
  if (node.groupBtn) {
    const countEl = node.groupBtn.querySelector(".tl-dur");
    if (countEl && countEl.textContent !== String(rows.length)) countEl.textContent = String(rows.length);
    const lbl = node.groupBtn.querySelector(".tl-lbl");
    const lblHtml = typeof tlGroupLabelHtml === "function" ? tlGroupLabelHtml(rows, ctx) : "tool calls";
    if (lbl && lbl.innerHTML !== lblHtml) lbl.innerHTML = lblHtml;
    tlApplyOpen({ btn: node.groupBtn, body: node.groupBody }, m, node.groupBtn.getAttribute("data-tl-key"), true);
  }
  const seenCalls = new Set();
  rows.forEach((row, idx) => {
    const callKey = `call:${row.key}`;
    seenCalls.add(callKey);
    let callNode = node.calls.get(callKey);
    if (!callNode) {
      callNode = tlCreateCallNode(row, m, ctx, idx === 0);
      node.calls.set(callKey, callNode);
    } else {
      tlUpdateCall(callNode, row, m, ctx, idx === 0);
    }
    const host = node.groupBody ?? node.body;
    const at = host.children[idx];
    if (at !== callNode.root) host.insertBefore(callNode.root, at ?? null);
  });
  for (const [callKey, callNode] of [...node.calls]) {
    if (!seenCalls.has(callKey)) { callNode.root.remove(); node.calls.delete(callKey); }
  }
}
/** Incremental timeline paint. Entries are keyed (work / prose:<index> /
 *  tasks:<messageIndex> / question:<toolCallId> / call:<key>); nodes are
 *  created once, updated in place, appended in order, and dropped when
 *  their entry disappears. Never touches scrollTop; never rebuilds the
 *  card. */
function paintTimeline(el, m, i) {
  const k = m._m ?? {};
  const p = typeof preferences !== "undefined" ? preferences : {};
  const events = Array.isArray(k.communications) ? k.communications : [];
  const live = Boolean(k.live);
  const card = el.querySelector(".tl-card");
  const rows = toolRowsFor(m, i);
  const extra = typeof tlTasksExtra === "function" ? tlTasksExtra(m, i) : null;
  const grouped = groupTimelineEntries(events, rows, live, extra);
  const entries = p.communicationLog ? grouped : grouped.filter((e) => e.type === "tasks" || e.type === "question");
  if (k.modes?.length && k.modeSummary) entries.unshift({ type: "mode", text: k.modeSummary, index: -1 });
  // A tasks/questions-only turn still renders the card; without
  // communications AND without tasks/questions there is nothing to show.
  if (!entries.length || (!events.length && !rows.length && !entries.some((e) => e.type === "tasks" || e.type === "question"))) {
    card?.remove();
    if (el._tl) delete el._tl;
    return;
  }
  const st = el._tl ??= { nodes: new Map(), raw: new Map() };
  const nowSeconds = k.activity ? Math.max(0, Math.floor((performance.now() - k.activity.started) / 1000)) : (events.length ? events[events.length - 1].seconds : 0);
  const ctx = {
    cap: Number.isFinite(p.toolOutputChars) ? p.toolOutputChars : TOOL_ARG_CHARS,
    registry: st.raw,
    nowSeconds,
    live,
    messageIndex: i,
  };
  let stack = card?.querySelector(".tl-stack");
  if (!card || !stack) {
    const fresh = document.createElement("div");
    fresh.className = "tl-card";
    const stackEl = document.createElement("div");
    stackEl.className = "tl-stack";
    fresh.appendChild(stackEl);
    const md = el.querySelector(".md");
    if (md) el.insertBefore(fresh, md);
    else el.appendChild(fresh);
    stack = stackEl;
  }
  const lastIdx = entries.length - 1;
  const seenKeys = new Set();
  entries.forEach((entry, idx) => {
    const key = tlEntryKey(entry);
    seenKeys.add(key);
    let node = st.nodes.get(key);
    if (!node) {
      node = tlCreateEntryNode(entry, m, ctx, idx === lastIdx);
      st.nodes.set(key, node);
    } else {
      tlUpdateEntry(node, entry, m, ctx, idx === lastIdx);
    }
    const at = stack.children[idx];
    if (at !== node.root) stack.insertBefore(node.root, at ?? null);
  });
  for (const child of [...stack.children]) {
    const key = tlNodeKey(child);
    if (key && !seenKeys.has(key)) {
      child.remove();
      st.nodes.delete(key);
    }
  }
}
/** Timeline click handling: in-place toggle / hunk expand / raw copy.
 *  Copy reads the registry (exact raw bytes), never a neighbouring <pre>. */
async function tlHandleClick(el, m, target) {
  const st = el._tl;
  const copyBtn = target.closest ? target.closest("[data-tl-copy]") : null;
  if (copyBtn) {
    const raw = tlCopyRawFor(st?.raw, copyBtn.getAttribute("data-tl-copy"));
    if (raw != null) await copyText(raw, copyBtn);
    return;
  }
  const hunk = target.closest ? target.closest(".tl-hunk") : null;
  if (hunk) {
    const id = hunk.getAttribute("data-tl-hunk");
    const diff = hunk.closest(".tl-diff");
    const open = hunk.getAttribute("aria-expanded") !== "true";
    hunk.setAttribute("aria-expanded", String(open));
    const n = hunk.getAttribute("data-tl-n");
    if (n) hunk.textContent = open ? `Hide ${n} lines` : `… ${n} more lines`;
    if (diff) for (const seg of diff.querySelectorAll(`pre[data-tl-hunk="${id}"]`)) seg.hidden = !open;
    return;
  }
  // A bottom-edge handle expands its section and marks it reader-owned —
  // exactly like the header toggle, so nothing auto-hides it afterwards.
  const edge = target.closest ? target.closest(".sec-edge") : null;
  if (edge) {
    const panel = edge.closest(".tl-panel");
    if (panel) {
      const panelToggle = panel.querySelector(".tl-panel-btn");
      if (panelToggle) return tlHandleClick(el, m, panelToggle);
      const pre = panel.querySelector("pre, .tl-rich");
      if (pre) {
        pre.dataset.clamp = "off";
        const kind = panel.getAttribute("data-tl-panel") ?? "";
        const rowBtn = panel.closest(".tl-call")?.querySelector(".tl-call-btn");
        const rowKey = rowBtn?.getAttribute("data-tl-key") ?? "";
        if (m && kind && rowKey.startsWith("call:")) tlSetOpen(m, `panel:${kind}:${rowKey.slice(5)}`, true);
      }
      return;
    }
    const wrap = edge.closest(".tl-call, .tl-entry, .tl-toolcalls");
    const rowToggle = wrap ? wrap.querySelector(":scope > .tl-call-btn, :scope > .tl-row-btn") : null;
    if (rowToggle) return tlHandleClick(el, m, rowToggle);
    return;
  }
  const panelBtn = target.closest ? target.closest(".tl-panel-btn") : null;
  if (panelBtn) {
    const open = panelBtn.getAttribute("aria-expanded") !== "true";
    panelBtn.setAttribute("aria-expanded", String(open));
    panelBtn._tlUser = true;
    const panel = panelBtn.closest(".tl-panel");
    const pre = panel?.querySelector("pre, .tl-rich");
    if (pre) pre.dataset.clamp = open ? "off" : "on";
    const kind = panel?.getAttribute("data-tl-panel") ?? "";
    const rowBtn = panelBtn.closest(".tl-call")?.querySelector(".tl-call-btn");
    const rowKey = rowBtn?.getAttribute("data-tl-key") ?? "";
    if (m && kind && rowKey.startsWith("call:")) tlSetOpen(m, `panel:${kind}:${rowKey.slice(5)}`, open);
    return;
  }
  const btn = target.closest ? target.closest(".tl-row-btn, .tl-call-btn") : null;
  if (!btn) return;
  const key = btn.getAttribute("data-tl-key");
  const open = btn.getAttribute("aria-expanded") !== "true";
  btn.setAttribute("aria-expanded", String(open));
  btn.setAttribute("data-state", open ? "open" : "closed");
  btn._tlUser = true; // the reader owns this row; paint must not re-fold it
  const body = btn.parentElement?.querySelector(":scope > .tl-body") ?? btn.nextElementSibling;
  if (body) body.dataset.clamp = open ? "off" : "on";
  if (key) tlSetOpen(m, key, open);
}
// ---- end transcript timeline ----