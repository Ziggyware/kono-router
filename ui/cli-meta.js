// Header health dot (integrated info).
(function meta() {
  const dot = document.createElement("span");
  dot.id = "cli-health-dot";
  dot.title = "host health";
  // Inside the actions cluster, not as a bare last header child:
  // header padding is 0 (flush layers), so a trailing header child
  // sat flush against the viewport edge and read as clipped.
  document.querySelector(".hactions, header, .topbar, nav")?.append(dot);
  let healthFails = 0;
  async function health() {
    try {
      const h = await globalThis.konoHealth(); if (!h) return;
      healthFails = 0;
      const mem = h?.memory?.memory_mb ?? h?.memory_mb ?? 0;
      dot.style.background = mem > 400 ? "#f85149" : mem > 300 ? "#ffa657" : "#7ee787";
      dot.title = `${mem}MB · ${h?.coverage?.configured_endpoints ?? "?"} endpoints`;
    } catch { if (++healthFails >= 3) dot.style.background = "#f85149"; }
  }
  setInterval(() => { if (!document.hidden) health(); }, 20000); health();
})();
// Anomaly glow on errored rows (the per-row "NN ch" chip is gone: counts
// live on the stream row itself and in the status dock).
setInterval(() => {
  document.querySelectorAll("#thread .is-err").forEach((e) => e.classList.add("anomaly-glow"));
}, 2500);
// Chat reliability: draft autosave + send guard.
(function reliability() {
  const input = document.querySelector("#cinput");
  if (!input) return;
  input.value = localStorage.getItem("kono-draft") || input.value;
  input.addEventListener("input", () => localStorage.setItem("kono-draft", input.value));
  document.querySelector("#csend")?.addEventListener("click", () => localStorage.removeItem("kono-draft"));
})();
// Enter-to-send guard: ignore IME composition sends.
(function imeGuard() {
  const input = document.querySelector("#cinput");
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.isComposing) e.stopImmediatePropagation();
  }, true);
})();
// Status dock (replaces the old "● transmitting · rows N" text line, the
// "chain:" breadcrumb and the context text line). One slim pill above the
// composer: what the agent is doing right now, from which provider, how
// fast, and how full the context window is. Quiet when idle.
(function statusDock() {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  const dock = document.createElement("div");
  dock.id = "cf-dock";
  dock.setAttribute("role", "status");
  dock.setAttribute("aria-live", "off");
  dock.dataset.state = "idle";
  dock.innerHTML =
    '<div class="cf-live"><span class="cf-orb" aria-hidden="true"></span>' +
    '<span class="cf-stage"></span><span class="cf-detail"></span></div>' +
    '<span class="cf-err" hidden></span>' +
    '<div class="cf-ctx" role="button" tabindex="0" title="Show the context this chat sends" aria-label="Show context breakdown"><span class="cf-ctx-label"></span>' +
    '<span class="cf-ctx-bar"><i></i></span><span class="cf-ctx-pct"></span></div>';
  composer.prepend(dock);
  const q = (s) => dock.querySelector(s);
  const el = { stage: q(".cf-stage"), detail: q(".cf-detail"), err: q(".cf-err"), label: q(".cf-ctx-label"), bar: q(".cf-ctx-bar i"), pct: q(".cf-ctx-pct") };
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const num = (n) => (n >= 10000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const dur = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`);
  const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  let since = 0, lastChars = 0, lastAt = 0, rate = 0;

  const lastAssistant = () => {
    try {
      const msgs = typeof conv !== "undefined" ? conv.messages : globalThis.conv?.messages;
      for (let i = (msgs?.length ?? 0) - 1; i >= 0; i--) if (msgs[i].role === "assistant") return msgs[i];
    } catch { /* conversation not ready */ }
    return null;
  };
  // Which stream is the signal: the winner, else the one furthest along.
  const leadRow = (k) => {
    const rows = (k?.streamRows ?? []).filter((r) => r.state !== "failed" && r.state !== "lost" && r.state !== "aborted");
    return rows.find((r) => r.state === "winner") ?? rows.sort((a, b) => (b.chars ?? 0) - (a.chars ?? 0))[0] ?? null;
  };
  const stageOf = (m, k) =>
    m?.content ? "Writing"
    : m?.reasoning_content ? "Thinking"
    : k?.toolRun ? "Running tools"
    : "Routing";

  function paintContext() {
    // The context is the whole serialized conversation — message text,
    // reasoning, and the tool call/result payloads that dominate builder
    // turns — not just the visible prose. Counting only m.content (the
    // old estimate) read far low on tool-heavy runs.
    let chars = 0;
    try {
      for (const m of (typeof conv !== "undefined" ? conv.messages : [])) {
        if (typeof m?.content === "string") chars += m.content.length;
        else if (m?.content != null) chars += JSON.stringify(m.content).length;
        if (typeof m?.reasoning_content === "string") chars += m.reasoning_content.length;
        if (Array.isArray(m?.tool_calls) && m.tool_calls.length) chars += JSON.stringify(m.tool_calls).length;
      }
    } catch { /* ignore */ }
    let windowSize = 128000;
    try {
      const id = document.querySelector("#cmodel")?.value?.trim();
      const w = typeof modelContext === "function" && typeof catalog !== "undefined" ? modelContext(catalog, id) : null;
      if (w) windowSize = w;
    } catch { /* default window */ }
    const tokens = Math.round(chars / 4);
    const pct = Math.min(100, (100 * tokens) / windowSize);
    setText(el.label, `context ~${num(tokens)}t`);
    setText(el.pct, `${pct < 1 && tokens ? "<1" : Math.round(pct)}%`);
    el.bar.style.width = `${pct}%`;
    dock.dataset.ctx = pct >= 90 ? "full" : pct >= 70 ? "warn" : "ok";
    dock.title = `~${tokens.toLocaleString()} of ${windowSize.toLocaleString()} tokens used by this conversation`;
  }

  function paint() {
    const live = Boolean(document.querySelector("#cstop:not([hidden])"));
    const errs = document.querySelectorAll("#thread .is-err").length;
    const now = performance.now();
    if (live) {
      if (!since) { since = now; lastChars = 0; lastAt = now; rate = 0; }
      const m = lastAssistant(), k = m?._m ?? {};
      const row = leadRow(k);
      const chars = row?.chars ?? ((m?.content?.length ?? 0) + (m?.reasoning_content?.length ?? 0));
      if (now - lastAt >= 450) {
        const inst = Math.max(0, chars - lastChars) / ((now - lastAt) / 1000);
        rate = rate ? rate * 0.6 + inst * 0.4 : inst;
        lastChars = chars; lastAt = now;
      }
      const failed = (k.streamRows ?? []).filter((r) => r.state === "failed" || r.state === "lost" || r.state === "aborted").length;
      const parts = [];
      const provider = row?.provider || k.provider;
      if (provider) parts.push(`<b>${esc(provider)}</b>`);
      if (chars) parts.push(`${num(chars)} ch`);
      if (rate >= 1) parts.push(`${num(Math.round(rate))} ch/s`);
      if (failed) parts.push(`${failed} failed over`);
      parts.push(dur(Math.round((now - since) / 1000)));
      setText(el.stage, `${stageOf(m, k)}…`);
      const html = parts.join(" · ");
      if (el.detail.innerHTML !== html) el.detail.innerHTML = html;
    } else since = 0;
    dock.dataset.state = live ? "live" : errs ? "error" : "idle";
    el.err.hidden = !errs;
    setText(el.err, errs ? `${errs} error${errs === 1 ? "" : "s"}` : "");
    paintContext();
  }
  // "context" above the chat opens the context view (segments + origins).
  const ctxBtn = q(".cf-ctx");
  const openCtx = (e) => { e?.preventDefault?.(); globalThis.KonoChatContext?.toggle?.(); };
  ctxBtn?.addEventListener("click", openCtx);
  ctxBtn?.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") openCtx(e); });
  paint();
  setInterval(() => { if (!document.hidden) paint(); }, 500);
})();
setInterval(() => document.querySelectorAll("#thread .msg .body").forEach((b) => {
  if (!(b.textContent || "").trim()) b.style.display = "none";
}), 1000);
// Novel: message pin on double-click.
document.addEventListener("dblclick", (e) => {
  const m = e.target.closest?.("#thread .msg");
  if (m) m.classList.toggle("pinned");
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const id = e.target.id || "";
  if (/key|secret|admin|password/i.test(id)) {
    e.preventDefault();
    document.querySelector("#tp-admin-save, [id*='save']")?.click();
  }
});
document.addEventListener("input", (e) => {
  if (e.target.tagName === "TEXTAREA") {
    e.target.style.height = "auto";
    e.target.style.height = Math.min(e.target.scrollHeight, innerHeight * 0.6) + "px";
  }
});
setInterval(() => document.querySelectorAll("small,span,div").forEach((el) => {
  // Only the chat subtitle. This used to also match /endpoints$/,
  // which hid the #conn label ("host · N endpoints") every 800ms
  // and left the connection button as a bare, unexplained dot.
  if (/^Your conversation workspace$/.test((el.textContent||"").trim()) && el.children.length===0)
    el.style.display = "none";
}), 800);
setInterval(() => document.querySelectorAll("body *").forEach((el) => {
  if (/Saving status/.test(el.textContent||"") && el.children.length < 3)
    el.style.display = "none";
}), 500);
setInterval(() => {
  const seen = new Set();
  document.querySelectorAll("#wsp button").forEach((b) => {
    const t = (b.textContent||"").trim();
    if ((t === "Code" || t === "Preview") && !b.querySelector("svg")) b.style.display = "none";
  });
}, 800);
setInterval(() => document.querySelectorAll("details,div").forEach((el) => {
  if (/Pixel diagnostics/.test(el.textContent||"") && el.children.length < 5) el.style.display = "none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp button").forEach((b) => {
  if ((b.textContent||"").trim() === "Inspect") b.childNodes.forEach((n) => { if (n.nodeType === 3) n.textContent = ""; });
}), 800);
setInterval(() => document.querySelectorAll("#wsp button").forEach((b) => {
  if (/^(Agent|Files|Code|Preview|Console|Tools|Inspect)$/.test((b.textContent||"").trim()))
    b.childNodes.forEach((n) => { if (n.nodeType === 3) n.textContent = ""; });
}), 800);
setInterval(() => document.querySelectorAll("#wsp p, #wsp h1, #wsp h2, #wsp h3").forEach((el) => {
  if (/workspace is live|agent just ran|watch the agent|planning your project/i.test(el.textContent||"")) el.style.display = "none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => {
  if (/workspace running task/i.test(el.textContent||"") && el.children.length < 3) el.style.display = "none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp button *").forEach((el) => {
  if (/^(Agent|Files|Code|Preview|Console|Tools|Inspect)/.test((el.textContent||"").trim()) && el.children.length===0) el.style.display="none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => {
  if (/^WORKSPACE$/i.test((el.textContent||"").trim()) && el.children.length===0) el.style.display="none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => {
  if (/workspace/i.test(el.textContent||"") && el.children.length===0 && el.textContent.length<20) el.style.display="none";
}), 800);
