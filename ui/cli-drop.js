// Thinking stream (user Dec 14): rectangle below the expand/contract
// view showing the actual incoming thinking text, syntax-highlighted
// like the code editor, scrolling as it arrives; collapses when the
// flow stops unless the user expanded it.
(function cliDrop() {
  const panel = document.createElement("div");
  panel.id = "cli-drop";
  panel.innerHTML = `<button type="button" id="cli-drop-toggle" aria-expanded="false">▸ thinking</button><div id="cli-drop-grid"><pre id="cli-drop-body" data-view-state-scroll="off"></pre><div id="cli-drop-rsvp"></div><pre id="cli-drop-lanes"></pre><div id="cli-drop-timeline"></div><div id="cli-drop-heat"></div></div>`;
  let expanded = false, hideTimer = 0, full = "";
  const body = panel.querySelector("#cli-drop-body");
  panel.querySelector("#cli-drop-toggle").addEventListener("click", (e) => {
    expanded = !expanded;
    e.currentTarget.textContent = expanded ? "▾ thinking" : "▸ thinking";
    e.currentTarget.setAttribute("aria-expanded", String(expanded));
    panel.classList.toggle("drop-expanded", expanded);
  });
  function dock() {
    const msgs = document.querySelectorAll("#thread .msg");
    const last = msgs[msgs.length - 1];
    if (!last) return;
    const tab = last.querySelector(":scope > .tv-tab");
    if (tab) tab.after(panel); else last.append(panel);
  }
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  function highlight(text) {
    return esc(text)
      .replace(/\b(function|const|let|var|return|if|else|for|while|class|import|export|await|async|new|typeof)\b/g, '<span class="tk-kw">$1</span>')
      .replace(/(&quot;[^&]*?&quot;|'[^'\n]*'|`[^`\n]*`)/g, '<span class="tk-str">$1</span>')
      .replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="tk-num">$1</span>')
      .replace(/\b([A-Z][A-Za-z0-9_]*)\b/g, '<span class="tk-type">$1</span>');
  }
  function feed(text) {
    if (!text) return;
    full += text;
    if (full.length > 20000) full = full.slice(-20000);
    dock();
    panel.hidden = false;
    body.innerHTML = highlight(full.slice(-6000));
    body.scrollTop = body.scrollHeight;
    clearTimeout(hideTimer);
    
  }
  const thread = document.querySelector("#thread");
  if (thread) {
    let seen = "";
    new MutationObserver(() => {
      const nodes = thread.querySelectorAll(".tl-thinking pre, .sr-row .sr-tail");
      let text = "";
      nodes.forEach((n) => { text += (n.textContent || "") + "\n"; });
      if (text.length > seen.length) { feed(text.slice(seen.length)); seen = text; }
      else if (text.length < seen.length) seen = text;
    }).observe(thread, { childList: true, subtree: true, characterData: true });
  }
  globalThis.cliDropFeed = feed;
})();
// Display modes (user Dec 14): 1 paced vertical scroll, 2 RSVP word
// at fixed point, 3 queue lanes, 4 timeline, 5 heat strip.
(function dropModes() {
  const panel = document.querySelector("#cli-drop");
  if (!panel) return;
  const bar = document.createElement("div");
  bar.id = "cli-drop-modes";
  bar.innerHTML = ["scroll", "rsvp", "lanes", "timeline", "heat"].map((m) =>
    `<button type="button" data-mode="${m}">${m}</button>`).join("");
  panel.prepend(bar);
  const body = panel.querySelector("#cli-drop-body");
  let mode = "scroll", rsvpTimer = 0, scrollTimer = 0;
  bar.addEventListener("click", (e) => {
    const m = e.target?.dataset?.mode;
    if (!m) return;
    mode = m;
    clearInterval(rsvpTimer); clearInterval(scrollTimer);
    const words = (body.textContent || "").split(/\s+/).filter(Boolean);
    if (mode === "rsvp") {
      let i = 0;
      body.className = "rsvp";
      rsvpTimer = setInterval(() => {
        if (i >= words.length) { clearInterval(rsvpTimer); return; }
        body.textContent = words[i++];
      }, 180);
    } else if (mode === "scroll") {
      body.className = "";
      body.scrollTop = 0;
      scrollTimer = setInterval(() => {
        body.scrollTop += 1;
        if (body.scrollTop + body.clientHeight >= body.scrollHeight) clearInterval(scrollTimer);
      }, 30);
    } else if (mode === "lanes") {
      const msgs = [...document.querySelectorAll("#thread .msg")];
      body.className = "";
      body.textContent = msgs.slice(-12).map((n, i) =>
        `${n.classList.contains("user") ? "USR" : "AST"} lane${i % 3} ${(n.textContent || "").length} ch`).join("\n");
    } else if (mode === "timeline") {
      body.className = "";
      body.textContent = [...document.querySelectorAll("#thread .msg")].map((_, i) => i % 10 === 0 ? "|" : "·").join("");
    } else if (mode === "heat") {
      body.className = "";
      body.textContent = [...document.querySelectorAll("#thread .msg")]
        .map((n) => "░▒▓█"[Math.min(3, Math.floor((n.textContent || "").length / 800))]).join("");
    }
  });
})();
// All modes at once: scroll + RSVP + lanes + timeline + heat live.
(function allModes() {
  const panel = document.querySelector("#cli-drop");
  if (!panel) return;
  const rsvp = panel.querySelector("#cli-drop-rsvp");
  const lanes = panel.querySelector("#cli-drop-lanes");
  const timeline = panel.querySelector("#cli-drop-timeline");
  const heat = panel.querySelector("#cli-drop-heat");
  const body = panel.querySelector("#cli-drop-body");
  let wi = 0;
  setInterval(() => {
    dock();
    const words = (body.textContent || "").split(/\s+/).filter(Boolean);
    if (words.length) rsvp.textContent = words[wi++ % words.length];
    const msgs = [...document.querySelectorAll("#thread .msg")];
    lanes.textContent = msgs.slice(-8).map((n, i) =>
      `${n.classList.contains("user") ? "USR" : "AST"} ${(n.textContent || "").length} ch`).join("\n");
    timeline.textContent = msgs.map((_, i) => i % 10 === 0 ? "|" : "·").join("");
    heat.textContent = msgs.map((n) => "░▒▓█"[Math.min(3, Math.floor((n.textContent || "").length / 800))]).join("");
  }, 220);
})();
// Always-on: dock into thread and seed with latest message text.
(function alwaysOn() {
  const panel = document.querySelector("#cli-drop");
  const body = panel?.querySelector("#cli-drop-body");
  setInterval(() => {
    const msgs = document.querySelectorAll("#thread .msg");
    const last = msgs[msgs.length - 1];
    if (last && panel && panel.parentElement !== last) last.append(panel);
    if (body && !body.textContent && last) body.textContent = (last.textContent || "").slice(-2000);
  }, 1500);
})();
// Thinking summary line: top keywords from stream.
(function summary() {
  const panel = document.querySelector("#cli-drop");
  if (!panel) return;
  const el = document.createElement("div");
  el.id = "cli-drop-summary";
  panel.append(el);
  setInterval(() => {
    const text = panel.querySelector("#cli-drop-body")?.textContent || "";
    const freq = {};
    text.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
      .filter((w) => w.length > 4).forEach((w) => freq[w] = (freq[w] || 0) + 1);
    el.textContent = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([w, n]) => `${w}×${n}`).join(" · ");
  }, 3000);
})();
// RSVP + timeline + lanes, integrated in thinking panel footer.
(function modesFooter() {
  const panel = document.querySelector("#cli-drop");
  if (!panel) return;
  const el = document.createElement("div");
  el.id = "cli-drop-modes-footer";
  el.innerHTML = `<span id="cli-rsvp"></span><span id="cli-timeline"></span>`;
  panel.append(el);
  let wi = 0;
  setInterval(() => {
    const words = (panel.querySelector("#cli-drop-body")?.textContent || "").split(/\s+/).filter(Boolean);
    const rsvp = el.querySelector("#cli-rsvp");
    if (words.length && rsvp) rsvp.textContent = words[wi++ % words.length];
    const msgs = [...document.querySelectorAll("#thread .msg")];
    const tl = el.querySelector("#cli-timeline");
    if (tl) tl.textContent = msgs.map((n, i) => (n.classList.contains("user") ? ">" : "$")).join("");
  }, 220);
})();
