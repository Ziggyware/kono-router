// Full-viewport information (user Dec 14): every inch shows data.
// Left rail: pool/cache. Right rail: host/session. Top ticker: rotating
// dense fields. All live from /health?lite=1 + DOM state.
(function cliRails() {
  const mk = (id) => { const d = document.createElement("div"); d.id = id; d.setAttribute("aria-hidden", "true"); document.body.append(d); return d; };
  const left = mk("cli-rail-left"), right = mk("cli-rail-right"), top = mk("cli-ticker");
  let h = null, tick = 0;
  const gauge = (v, max, n = 12) => { const k = Math.max(0, Math.min(n, Math.round(n * v / Math.max(1, max)))); return "█".repeat(k) + "░".repeat(n - k); };
  const esc = (x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const colorize = (t) => esc(t)
    .replace(/^(\[[A-Z/]+\])$/gm, '<b class="rail-h">$1</b>')
    .replace(/^✗ (.*)$/gm, '<span class="rail-err">✗ $1</span>')
    .replace(/^&gt; (.*)$/gm, '<span class="rail-user">&gt; $1</span>')
    .replace(/^\$ (.*)$/gm, '<span class="rail-asst">$ $1</span>')
    .replace(/(\d+(?:\.\d+)?)(MB|KB|ms|s|m|t|ch)/g, '<span class="rail-num">$1$2</span>');
  function paint() {
    const mem = h?.memory?.memory_mb ?? h?.memory_mb ?? 0;
    const msgs = document.querySelectorAll("#thread .msg").length;
    const tools = document.querySelectorAll("#thread .tl-row").length;
    const streams = document.querySelectorAll("#thread .sr-row").length;
    const errs = document.querySelectorAll("#thread .is-err, #thread .err").length;
    left.innerHTML = colorize([
      "[POOL]", `${h?.coverage?.configured_endpoints ?? "?"} endpoints`,
      "[CACHE]", `hit ${h?.cache?.hits ?? 0}`, `miss ${h?.cache?.misses ?? 0}`,
      gauge(h?.cache?.hits ?? 0, (h?.cache?.hits ?? 0) + (h?.cache?.misses ?? 0)),
      `${Math.round((h?.cache?.bytesServed ?? 0) / 1024)}KB served`,
      `entries ${h?.cache?.entries ?? 0}`, "",
      "[THREAD]", `${msgs} msgs`, `${tools} tool rows`, `${streams} streams`, `${errs} errors`, "",
      "[MODE]", document.querySelector("[data-mode].on")?.textContent?.trim() ?? "auto", "",
      "[BUGS/ERRORS]", ...[...document.querySelectorAll("#thread .is-err, #thread .err, #thread .sr-row.is-err")]
        .slice(-6).map((n) => "✗ " + (n.textContent || "").trim().slice(0, 42)),
      document.querySelectorAll("#thread .is-err").length ? "" : "none visible", "",
      "[HISTORY]", ...[...document.querySelectorAll("#thread .msg")].slice(-5)
        .map((n) => (n.classList.contains("user") ? "> " : "$ ") + (n.textContent || "").trim().slice(0, 40)),
    ].join("\n"));
    const perf = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : "?";
    right.innerHTML = colorize([
      "[HOST]", `rss ${mem}MB`, gauge(mem, 512), `heap ${h?.heap_mb ?? "?"}MB`,
      `headroom ${512 - mem}MB`, `up ${Math.floor((h?.uptime_s ?? 0) / 60)}m`,
      h?.memory?.level ?? "", `governor ${h?.memory?.governor ?? "armed"}`, "",
      navigator.onLine ? "online" : "offline",
      "[SESSION]", `${msgs} msgs`, new Date().toLocaleTimeString(),
      `scroll ${Math.round(scrollY)}px`,
      `focus ${document.activeElement?.id || document.activeElement?.tagName || "-"}`, "",
      "[STATE]", document.hidden ? "hidden" : "visible",
      `tick ${tick}`, `health ${h ? "ok" : "?"}`,
    ].join("\n"));
    const fields = [
      `mem ${mem}/512MB ${gauge(mem, 512, 20)}`,
      `cache hit ${h?.cache?.hits ?? 0} miss ${h?.cache?.misses ?? 0}`,
      `uptime ${Math.floor((h?.uptime_s ?? 0) / 3600)}h${Math.floor(((h?.uptime_s ?? 0) % 3600) / 60)}m · heap ${h?.heap_mb ?? "?"}MB`,
      `${msgs} messages in thread`,
    ];
    top.textContent = "▸ " + fields[tick % fields.length] + "  ·  " + fields[(tick + 1) % fields.length];
  }
  async function refresh() { try { h = (await globalThis.konoHealth()) ?? h; } catch { /* keep */ } paint(); }
  setInterval(() => { tick++; paint(); }, 3000);
  setInterval(() => { if (!document.hidden) refresh(); }, 20000);
  refresh();
})();
// Density layer 2: rotating rail pages + bottom strip + data backdrop.
(function density2() {
  const bottom = document.createElement("div");
  bottom.id = "cli-bottom";
  document.body.append(bottom);
  let page = 0;
  setInterval(() => {
    page++;
    const rows = document.querySelectorAll("#thread .msg, #thread .tl-row, #thread .sr-row").length;
    bottom.textContent = `rows ${rows} · ${new Date().toLocaleTimeString()} · scroll ${Math.round(scrollY)} · page ${page}`;
  }, 2000);
})();
// Operator block: distance-to-failure + causal chain + attention queue.
(function operatorBlock() {
  const el = document.createElement("div");
  el.id = "cli-operator";
  document.body.append(el);
  setInterval(async () => {
    if (document.hidden) return; // was the one health caller with no hidden guard
    let h = null;
    try { h = (await globalThis.konoHealth()) ?? h; } catch { /* keep */ }
    const mem = h?.memory?.memory_mb ?? h?.memory_mb ?? 0;
    const chain = [...document.querySelectorAll("#thread .sr-row")].slice(-6)
      .map((n) => (n.textContent || "").trim().slice(0, 34)).join(" → ");
    const errs = document.querySelectorAll("#thread .is-err").length;
    el.innerHTML = `<span class="rail-h">[MARGIN]</span> mem ${512 - mem}MB headroom · ` +
      `<span class="rail-h">[CHAIN]</span> ${chain || "idle"} · ` +
      `<span class="${errs ? "rail-err" : "rail-h"}">[ATTENTION]</span> ${errs ? errs + " errors" : "clear"}`;
  }, 5000);
})();
// Detail layer: per-area deep fields rotating in right rail footer.
(function detailLayer() {
  const el = document.createElement("div");
  el.id = "cli-detail";
  document.body.append(el);
  const areas = [
    () => `[CHAT] msgs ${document.querySelectorAll("#thread .msg").length} user ${document.querySelectorAll("#thread .msg.user").length} asst ${document.querySelectorAll("#thread .msg:not(.user)").length}`,
    () => `[TOOLS] rows ${document.querySelectorAll("#thread .tl-row").length} streams ${document.querySelectorAll("#thread .sr-row").length} errors ${document.querySelectorAll("#thread .is-err").length}`,
    () => `[QUEUE] lanes ${[...document.querySelectorAll("#thread .msg")].slice(-5).map((n) => (n.textContent || "").length).join("/")}`,
    () => `[CLIENT] heap ${performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) + "MB" : "?"} scroll ${Math.round(scrollY)}`,
  ];
  let i = 0;
  setInterval(() => { el.textContent = areas[i++ % areas.length](); }, 3500);
})();
