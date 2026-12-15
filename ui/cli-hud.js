// Console HUD (user Dec 14): rotating information areas — more state
// than fits one screen, cycled like a console app status deck.
// Panels: host · providers · cache · session. Rotates every 4s,
// pauses on hover/touch, tap advances. Data: /health?lite=1.
(function cliHud() {
  const bar = document.createElement("div");
  bar.id = "cli-hud";
  bar.setAttribute("aria-label", "Console status deck");
  document.body.append(bar);
  let health = null, idx = 0, paused = false, zoomed = false, lastAt = 0;
  const memHist = [];
  const spark = (vals) => { const g = "▁▂▃▄▅▆▇█"; if (vals.length < 2) return ""; const lo = Math.min(...vals), hi = Math.max(...vals), r = Math.max(1, hi - lo); return vals.slice(-24).map((v) => g[Math.min(7, Math.floor(((v - lo) / r) * 8))]).join(""); };
  const gauge = (v, max) => { const n = Math.max(0, Math.min(10, Math.round(10 * v / Math.max(1, max)))); return "[" + "█".repeat(n) + "░".repeat(10 - n) + "]"; };
  const delta = (vals) => vals.length < 2 ? "" : vals.at(-1) > vals.at(-2) ? " ▲" : vals.at(-1) < vals.at(-2) ? " ▼" : " ●";
  const panels = () => {
    const h = health || {};
    const mem = h.memory?.memory_mb ?? h.memory_mb;
    return [
      ["HOST", `mem ${mem ?? "?"}MB${delta(memHist)} ${spark(memHist)} · ${h.memory?.level ?? ""} · auth ${h.security?.auth_enabled ? "on" : "off"}`],
      ["POOL", `${h.coverage?.configured_endpoints ?? "?"} endpoints · ${h.coverage?.catalog_tuples ?? "?"} tuples`],
      ["EMBED", typeof embedHealthText === "function" ? embedHealthText(h).text : "embed ?"],
      ["CACHE", `hits ${h.cache?.hits ?? 0} · miss ${h.cache?.misses ?? 0} · ${Math.round((h.cache?.bytesServed ?? 0) / 1024)}KB served`],
      ["SESSION", `${document.querySelectorAll("#thread .msg").length} msgs · ${new Date().toLocaleTimeString()} · ${navigator.onLine ? "online" : "offline"}`],
      ["UPTIME", `${Math.floor((h.uptime_s ?? 0) / 3600)}h${Math.floor(((h.uptime_s ?? 0) % 3600) / 60)}m · heap ${h.heap_mb ?? "?"}MB · rss ${mem ?? "?"}MB/512 ${gauge(mem ?? 0, 512)}`],
      ["HITRATE", `${gauge(h.cache?.hits ?? 0, Math.max(1, (h.cache?.hits ?? 0) + (h.cache?.misses ?? 0)))} ${Math.round(100 * (h.cache?.hits ?? 0) / Math.max(1, (h.cache?.hits ?? 0) + (h.cache?.misses ?? 0)))}% cache hits`],
    ];
  };
  function paint() {
    const ps = panels();
    const [name, body] = ps[idx % ps.length];
    bar.innerHTML = `<span class="hud-name">[${name}]</span><span class="hud-body"></span><span class="hud-dots">${ps.map((_, i) => i === idx % ps.length ? "●" : "○").join("")}</span>`;
    const bodyEl = bar.querySelector(".hud-body");
    bar.style.opacity = lastAt && Date.now() - lastAt > 45000 ? ".55" : "1"; // age tint: stale dims
    bodyEl.textContent = body;
    // Overflow text scrolls slowly instead of truncating (user Dec 14).
    requestAnimationFrame(() => {
      const shift = bodyEl.scrollWidth - bodyEl.clientWidth;
      if (shift > 8) {
        bodyEl.innerHTML = `<span class="cli-marquee"></span>`;
        const span = bodyEl.firstChild;
        span.textContent = body;
        span.style.setProperty("--marquee-shift", `-${shift}px`);
      }
    });
  }
  async function refresh() {
    try {
      health = await globalThis.konoHealth(); if (!health) { paint(); return; }
      const mem = health.memory?.memory_mb ?? health.memory_mb;
      if (Number.isFinite(mem)) { memHist.push(mem); if (memHist.length > 48) memHist.shift(); }
      lastAt = Date.now();
    } catch { /* keep last */ }
    paint();
  }
  bar.addEventListener("pointerenter", () => { paused = true; });
  bar.addEventListener("pointerleave", () => { paused = false; });
  bar.addEventListener("click", () => { idx++; paint(); });
  bar.addEventListener("dblclick", () => { zoomed = !zoomed; bar.classList.toggle("hud-zoom", zoomed); paused = zoomed; });
  setInterval(() => { if (!paused && !document.hidden) { idx++; paint(); } }, 4000);
  setInterval(() => { if (!document.hidden) refresh(); }, 30000);
  refresh();
})();
