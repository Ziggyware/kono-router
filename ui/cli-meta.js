// Per-message margin metadata + header health dot (integrated info).
(function meta() {
  const dot = document.createElement("span");
  dot.id = "cli-health-dot";
  dot.title = "host health";
  document.querySelector("header, .topbar, nav")?.append(dot);
  async function health() {
    try {
      const h = await (await fetch("/health?lite=1")).json();
      const mem = h?.memory?.memory_mb ?? h?.memory_mb ?? 0;
      dot.style.background = mem > 400 ? "#f85149" : mem > 300 ? "#ffa657" : "#7ee787";
      dot.title = `${mem}MB · ${h?.coverage?.configured_endpoints ?? "?"} endpoints`;
    } catch { dot.style.background = "#f85149"; }
  }
  setInterval(health, 20000); health();
  setInterval(() => {
    document.querySelectorAll("#thread .msg:not([data-meta])").forEach((m) => {
      m.dataset.meta = "1";
      const s = document.createElement("span");
      s.className = "msg-meta";
      s.textContent = `${(m.textContent || "").length}ch`;
      m.append(s);
    });
  }, 2000);
})();
// Context fill line inside composer + anomaly surfacing.
(function useful() {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  const line = document.createElement("div");
  line.id = "cli-context-line";
  composer.prepend(line);
  setInterval(() => {
    const msgs = [...document.querySelectorAll("#thread .msg")];
    const chars = msgs.reduce((a, m) => a + (m.textContent || "").length, 0);
    const tokens = Math.round(chars / 4);
    const pct = Math.min(100, Math.round(100 * tokens / 128000));
    const errs = document.querySelectorAll("#thread .is-err").length;
    line.innerHTML = `<span>context ~${tokens}t</span><span class="ctx-bar"><span style="width:${pct}%"></span></span><span>${pct}%</span>` +
      (errs ? `<span class="rail-err">${errs} errors</span>` : "");
  }, 3000);
})();
// Applied prompt: inline chips in tool rows (duration/size), anomaly glow.
(function chips() {
  setInterval(() => {
    document.querySelectorAll("#thread .tl-row:not([data-chip])").forEach((r) => {
      r.dataset.chip = "1";
      const c = document.createElement("span");
      c.className = "row-chip";
      c.textContent = `${(r.textContent || "").length}ch`;
      r.append(c);
    });
    document.querySelectorAll("#thread .is-err").forEach((e) => e.classList.add("anomaly-glow"));
  }, 2500);
})();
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
// Implemented from the 100: causal chain, attention queue, age tint.
(function implemented() {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  const el = document.createElement("div");
  el.id = "cli-chain";
  composer.prepend(el);
  setInterval(() => {
    const chain = [...document.querySelectorAll("#thread .sr-row")].slice(-5)
      .map((n) => (n.textContent || "").trim().slice(0, 28)).join(" → ");
    const errs = document.querySelectorAll("#thread .is-err").length;
    el.textContent = (chain ? `chain: ${chain}` : "") + (errs ? ` · ⚠ ${errs} errors` : "");
    el.style.display = el.textContent ? "block" : "none";
  }, 3000);
})();
// Heat strip + timeline ticks in composer context line.
(function heatTimeline() {
  const line = document.querySelector("#cli-context-line");
  if (!line) return;
  const el = document.createElement("span");
  el.id = "cli-heat";
  line.append(el);
  setInterval(() => {
    const msgs = [...document.querySelectorAll("#thread .msg")];
    el.textContent = msgs.map((n) => "░▒▓█"[Math.min(3, Math.floor((n.textContent || "").length / 800))]).join("");
  }, 3000);
})();
// Sticky transmission status: always visible above composer.
(function transmission() {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  const el = document.createElement("div");
  el.id = "cli-transmission";
  composer.prepend(el);
  setInterval(() => {
    const rows = [...document.querySelectorAll("#thread .sr-row")];
    const last = rows[rows.length - 1];
    const stop = document.querySelector("#cstop:not([hidden])");
    el.textContent = stop ? `● transmitting — ${(last?.textContent || "").trim().slice(0, 90)}` : "○ idle";
    el.classList.toggle("live", Boolean(stop));
  }, 800);
})();
setInterval(() => document.querySelectorAll("#thread .msg .body").forEach((b) => {
  if (!(b.textContent || "").trim()) b.style.display = "none";
}), 1000);
// Hyperdense telemetry line: every field color-coded.
(function hyper() {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  const el = document.createElement("div");
  el.id = "cli-hyper";
  composer.prepend(el);
  const paint = async () => {
    try {
      const h = await (await fetch("/health?lite=1")).json();
      const t = h.telemetry || {}, c = h.cache || {};
      el.innerHTML =
        `<span class=d>ep</span> <span class=g>${h.coverage?.configured_endpoints}</span> ` +
        `<span class=d>cat</span> <span class=o>${h.coverage?.catalog_tuples}</span> ` +
        `<span class=d>mem</span> <span class=g>${h.memory_mb}MB</span> ` +
        `<span class=d>heap</span> <span class=o>${h.heap_mb}MB</span> ` +
        `<span class=d>up</span> <span class=o>${h.uptime_s}s</span> ` +
        `<span class=d>tools</span> <span class=g>✓${t.tool_calls}</span> <span class=r>✗${t.tool_errors}</span> ` +
        `<span class=d>repair</span> <span class=v>${t.tool_repairs}</span> ` +
        `<span class=d>cache</span> <span class=g>${c.hits}h</span>/<span class=o>${c.misses}m</span> ` +
        `<span class=d>prov</span> <span class=g>${t.providers_active}</span>`;
    } catch {}
  };
  paint(); setInterval(paint, 15000);
})();
