// Console HUD (user Dec 14): rotating information areas — more state
// than fits one screen, cycled like a console app status deck.
// Panels: host · providers · cache · session. Rotates every 4s,
// pauses on hover/touch, tap advances. Data: /health?lite=1.
(function cliHud() {
  const bar = document.createElement("div");
  bar.id = "cli-hud";
  bar.setAttribute("aria-label", "Console status deck");
  document.body.append(bar);
  let health = null, idx = 0, paused = false;
  const panels = () => {
    const h = health || {};
    const mem = h.memory?.memory_mb ?? h.memory_mb;
    return [
      ["HOST", `mem ${mem ?? "?"}MB · ${h.memory?.level ?? ""} · auth ${h.security?.auth_enabled ? "on" : "off"}`],
      ["POOL", `${h.coverage?.configured_endpoints ?? "?"} endpoints · ${h.coverage?.catalog_tuples ?? "?"} tuples`],
      ["CACHE", `hits ${h.cache?.hits ?? 0} · miss ${h.cache?.misses ?? 0} · ${Math.round((h.cache?.bytesServed ?? 0) / 1024)}KB served`],
      ["SESSION", `${document.querySelectorAll("#thread .msg").length} msgs · ${new Date().toLocaleTimeString()} · ${navigator.onLine ? "online" : "offline"}`],
    ];
  };
  function paint() {
    const ps = panels();
    const [name, body] = ps[idx % ps.length];
    bar.innerHTML = `<span class="hud-name">[${name}]</span><span class="hud-body"></span><span class="hud-dots">${ps.map((_, i) => i === idx % ps.length ? "●" : "○").join("")}</span>`;
    const bodyEl = bar.querySelector(".hud-body");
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
    try { health = await (await fetch("/health?lite=1")).json(); } catch { /* keep last */ }
    paint();
  }
  bar.addEventListener("pointerenter", () => { paused = true; });
  bar.addEventListener("pointerleave", () => { paused = false; });
  bar.addEventListener("click", () => { idx++; paint(); });
  setInterval(() => { if (!paused && !document.hidden) { idx++; paint(); } }, 4000);
  setInterval(refresh, 30000);
  refresh();
})();
