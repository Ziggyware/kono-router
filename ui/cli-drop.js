// Thinking drop panel (user Dec 14): incoming thinking/stream text is
// shown as a fast-rotating colorized drop panel across the view —
// chunks cycle quickly so the user sees content flowing, not waiting.
(function cliDrop() {
  const panel = document.createElement("div");
  panel.id = "cli-drop";
  panel.hidden = true;
  document.body.append(panel);
  const COLORS = ["#7ee787", "#79c0ff", "#d2a8ff", "#ffa657", "#a5d6ff", "#ff7b72"];
  let chunks = [], idx = 0, hideTimer = 0;
  function feed(text) {
    const words = String(text || "").split(/\s+/).filter(Boolean);
    if (!words.length) return;
    for (let i = 0; i < words.length; i += 6) chunks.push(words.slice(i, i + 6).join(" "));
    if (chunks.length > 240) chunks = chunks.slice(-240);
    panel.hidden = false;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { panel.hidden = true; }, 6000);
  }
  setInterval(() => {
    if (panel.hidden || !chunks.length) return;
    const c = chunks[idx % chunks.length];
    idx++;
    panel.innerHTML = "";
    c.split(" ").forEach((w, i) => {
      const s = document.createElement("span");
      s.textContent = w + " ";
      s.style.color = COLORS[(idx + i) % COLORS.length];
      panel.append(s);
    });
  }, 420);
  const thread = document.querySelector("#thread");
  if (thread) {
    let seen = "";
    new MutationObserver(() => {
      const nodes = thread.querySelectorAll(".tl-thinking pre, .sr-row .sr-tail, .tv-title");
      let text = "";
      nodes.forEach((n) => { text += " " + (n.textContent || ""); });
      if (text.length > seen.length) { feed(text.slice(seen.length)); seen = text; }
      else if (text.length < seen.length) seen = text;
    }).observe(thread, { childList: true, subtree: true, characterData: true });
  }
  globalThis.cliDropFeed = feed;
})();
