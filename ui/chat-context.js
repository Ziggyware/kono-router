// Context view (user 2026-12-19): clicking "context" above the chat shows
// exactly what this chat sends to the model — every content segment as its
// own block, color-coded by where the text came from, with sizes and a
// clamped preview (the shared 4-line clamp + expand edge). The stacked bar
// is the same data as one proportional visualization.
(function chatContext() {
  const KINDS = {
    system: { label: "system prompt", color: "#ffa657" },
    instructions: { label: "instructions", color: "#e3b341" },
    user: { label: "you", color: "#7ee787" },
    attachment: { label: "attachment", color: "#f778ba" },
    assistant: { label: "assistant", color: "#79c0ff" },
    thinking: { label: "thinking", color: "#a371f7" },
    "tool-call": { label: "tool call", color: "#d2a8ff" },
    "tool-result": { label: "tool result", color: "#39c5cf" },
    router: { label: "router adds", color: "#8b949e" },
  };
  const tOf = (c) => typeof c === "string" ? c
    : Array.isArray(c) ? c.filter((b) => b && b.type === "text").map((b) => b.text ?? "").join("")
    : c == null ? "" : JSON.stringify(c);
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const kfmt = (n) => n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  const est = (t) => Math.ceil(String(t ?? "").length / 4);

  // Every segment the next request carries, in wire order, each tagged
  // with the origin its text came from. wireHistory (the exact wire
  // filter) is used when the bundle provides it; degraded/partial turns
  // then drop out here exactly as they do on the wire.
  function segments() {
    const out = [];
    const sys = (document.querySelector("#psys")?.value ?? "").trim();
    if (sys) out.push({ kind: "system", label: "system prompt", text: sys });
    let directive = "";
    try { directive = String(globalThis.generationSettings?.()?.directive ?? "").trim(); } catch { /* settings not ready */ }
    if (directive) out.push({ kind: "instructions", label: "custom instructions", text: directive });
    let msgs = [];
    try { msgs = (typeof conv !== "undefined" ? conv.messages : globalThis.conv?.messages) ?? []; } catch { /* conversation not ready */ }
    const wire = typeof globalThis.wireHistory === "function" ? globalThis.wireHistory
      : typeof wireHistory === "function" ? wireHistory
      : (list) => list;
    let list;
    try { list = wire(msgs); } catch { list = msgs; }
    for (const m of list) {
      if (!m) continue;
      if (m.role === "user") {
        const text = tOf(m.content);
        if (text) out.push({ kind: "user", label: "you", text });
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (b && b.type === "image_url") out.push({ kind: "attachment", label: "image attachment", text: "[image sent as pixels]", chars: 0 });
        }
      } else if (m.role === "tool") {
        out.push({ kind: "tool-result", label: m.name || "tool result", text: tOf(m.content) });
      } else if (m.role === "assistant") {
        if (m.reasoning_content) out.push({ kind: "thinking", label: "thinking", text: String(m.reasoning_content) });
        const text = tOf(m.content);
        if (text) out.push({ kind: "assistant", label: "assistant", text });
        for (const t of m.tool_calls ?? []) {
          out.push({ kind: "tool-call", label: `${t?.function?.name ?? "tool"} call`, text: String(t?.function?.arguments ?? "") });
        }
      }
    }
    out.push({
      kind: "router", label: "router adds on top (tool schemas · policy · workspace context)",
      text: "Assembled server-side from the router's tool schemas and discipline preambles — not visible here.", chars: 0,
    });
    for (const seg of out) {
      seg.chars = seg.chars ?? String(seg.text ?? "").length;
      seg.tokens = est(seg.text);
    }
    return out;
  }

  function panel() {
    let el = document.querySelector("#ctx-panel");
    if (el) return el;
    el = document.createElement("section");
    el.id = "ctx-panel";
    el.hidden = true;
    el.setAttribute("aria-label", "Chat context");
    const anchor = document.querySelector("#task-pin") ?? document.querySelector("#thread");
    if (anchor) anchor.before(el); else document.querySelector(".chat-topbar")?.after(el);
    return el;
  }

  function render() {
    const el = panel();
    const segs = segments();
    const total = segs.reduce((a, s) => a + s.tokens, 0);
    const bar = segs.map((s) => {
      const meta = KINDS[s.kind] ?? { color: "#8b949e", label: s.kind };
      return `<i style="flex:${Math.max(s.tokens, 1)};background:${meta.color}" title="${esc(meta.label)} · ~${s.tokens}t"></i>`;
    }).join("");
    const legend = Object.entries(KINDS).filter(([k]) => segs.some((s) => s.kind === k))
      .map(([k, meta]) => `<span class="ctx-lg"><i style="background:${meta.color}"></i>${esc(meta.label)}</span>`).join("");
    const rows = segs.map((s, i) => {
      const meta = KINDS[s.kind] ?? { color: "#8b949e", label: s.kind };
      return `<div class="ctx-seg" data-ctx-i="${i}"><div class="ctx-seg-head"><span class="ctx-chip" style="background:${meta.color}"></span><span class="ctx-kind">${esc(meta.label)}</span><span class="ctx-lbl">${esc(s.label)}</span><span class="ctx-size">${kfmt(s.chars)} ch · ~${s.tokens}t</span></div><pre class="ctx-text" data-clamp="on">${esc(s.text)}</pre>${s.text ? '<div class="sec-edge" role="button" tabindex="0" aria-label="Expand segment" title="Expand"></div>' : ""}</div>`;
    }).join("");
    el.innerHTML = `<div class="ctx-head"><b>context</b><span class="dim">${segs.length} segments · ~${kfmt(total)}t</span><button class="btn q" id="ctx-close" type="button" aria-label="Close context view">✕</button></div><div class="ctx-viz" aria-hidden="true">${bar}</div><div class="ctx-legend">${legend}</div><div class="ctx-segs">${rows}</div>`;
    const close = el.querySelector("#ctx-close");
    if (close) close.addEventListener("click", () => toggle(false));
    el.onclick = (e) => {
      const edge = e.target.closest?.(".sec-edge");
      if (!edge) return;
      const pre = edge.previousElementSibling;
      if (pre && pre.dataset && pre.dataset.clamp != null) pre.dataset.clamp = "off";
    };
    const btn = document.querySelector("#ctx-btn");
    if (btn) {
      btn.setAttribute("aria-expanded", String(!el.hidden));
      const t = btn.querySelector(".ctx-btn-t");
      if (t) t.textContent = `context ~${kfmt(total)}t`;
    }
  }

  function toggle(force) {
    const el = panel();
    el.hidden = force === undefined ? !el.hidden : !force;
    if (!el.hidden) render();
    const btn = document.querySelector("#ctx-btn");
    if (btn) btn.setAttribute("aria-expanded", String(!el.hidden));
    return !el.hidden;
  }

  // Keep the estimate on the button fresh while the conversation moves.
  setInterval(() => {
    if (document.hidden) return;
    const el = document.querySelector("#ctx-panel");
    if (el && !el.hidden) render();
    else {
      const btn = document.querySelector("#ctx-btn");
      const t = btn?.querySelector(".ctx-btn-t");
      if (t) {
        let total = 0;
        try { for (const s of segments()) total += s.tokens; } catch { /* not ready */ }
        t.textContent = `context ~${kfmt(total)}t`;
      }
    }
  }, 1500);

  globalThis.KonoChatContext = { segments, render, toggle, KINDS, est };
  // The "context" button above the chat, and the status-dock readout
  // (wired in cli-meta.js), both open this view.
  document.querySelector("#ctx-btn")?.addEventListener("click", () => toggle());
})();
