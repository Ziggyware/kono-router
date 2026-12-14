// Thinking stream (user Dec 14): rectangle below the expand/contract
// view showing the actual incoming thinking text, syntax-highlighted
// like the code editor, scrolling as it arrives; collapses when the
// flow stops unless the user expanded it.
(function cliDrop() {
  const panel = document.createElement("div");
  panel.id = "cli-drop";
  panel.hidden = true;
  panel.innerHTML = `<button type="button" id="cli-drop-toggle" aria-expanded="false">▸ thinking</button><pre id="cli-drop-body"></pre>`;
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
    hideTimer = setTimeout(() => { if (!expanded) panel.hidden = true; }, 8000);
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
