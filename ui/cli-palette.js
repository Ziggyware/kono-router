// Avant-garde batch (user Dec 14): universal : command palette,
// console boot sequence, favicon+title status ticker.
(function cliPalette() {
  const boot = document.createElement("div");
  boot.id = "cli-boot";
  boot.remove();
  document.body.append(boot);
  setTimeout(() => boot.classList.add("boot-done"), 2600);

  const pal = document.createElement("div");
  pal.id = "cli-palette"; pal.hidden = true;
  pal.innerHTML = `<span class="cli-prompt">:</span><input id="cli-palette-in" type="text" autocomplete="off" spellcheck="false" placeholder="chat · media · tools · traces · save · find · help" aria-label="Command palette"><span id="cli-palette-out"></span>`;
  document.body.append(pal);
  const inp = pal.querySelector("#cli-palette-in");
  const out = pal.querySelector("#cli-palette-out");
  const nav = (name) => document.querySelector(`[data-view="${name}"], [data-nav="${name}"]`)?.click();
  function run(raw) {
    const [cmd, ...rest] = String(raw || "").trim().toLowerCase().split(/\s+/);
    if (["chat", "media", "tools", "traces"].includes(cmd)) { nav(cmd); out.textContent = cmd; }
    else if (cmd === "help") out.textContent = "chat media tools traces · Esc closes";
    else if (cmd === "top") { window.scrollTo({ top: 0, behavior: "smooth" }); out.textContent = "top"; }
    else out.textContent = "unknown: " + cmd;
  }
  document.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    if (e.key === ":" && tag !== "INPUT" && tag !== "TEXTAREA") { e.preventDefault(); pal.hidden = false; inp.focus(); }
    else if (e.key === "Escape" && !pal.hidden) { pal.hidden = true; }
    else if (e.key === "Enter" && document.activeElement === inp) { run(inp.value); inp.value = ""; setTimeout(() => { pal.hidden = true; }, 600); }
  });

  // Favicon + title carry live status (peripheral visibility).
  const link = document.querySelector("link[rel~='icon']") || Object.assign(document.createElement("link"), { rel: "icon" });
  document.head.append(link);
  let tickerFails = 0;
  async function ticker() {
    try {
      const h = await globalThis.konoHealth(); if (!h) return;
      tickerFails = 0;
      const mem = h.memory?.memory_mb ?? h.memory_mb;
      document.title = `[${mem}MB · ${h.coverage?.configured_endpoints ?? "?"}ep] konorouter`;
      const color = mem > 400 ? "#f85149" : mem > 300 ? "#d29922" : "#7ee787";
      link.href = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#050607"/><text x="2" y="13" font-family="monospace" font-size="12" fill="${color}">K</text></svg>`);
    } catch { if (++tickerFails >= 3) document.title = "[offline] konorouter"; }
  }
  setInterval(() => { if (!document.hidden) ticker(); }, 30000); ticker();
})();
