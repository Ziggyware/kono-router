// Full-viewport information (user Dec 14): every inch shows data.
// Left rail: pool/cache. Right rail: host/session. Top ticker: rotating
// dense fields. All live from /health?lite=1 + DOM state.
(function cliRails() {
  const mk = (id) => { const d = document.createElement("div"); d.id = id; d.setAttribute("aria-hidden", "true"); document.body.append(d); return d; };
  const left = mk("cli-rail-left"), right = mk("cli-rail-right"), top = mk("cli-ticker");
  let h = null, tick = 0;
  const gauge = (v, max, n = 12) => { const k = Math.max(0, Math.min(n, Math.round(n * v / Math.max(1, max)))); return "█".repeat(k) + "░".repeat(n - k); };
  function paint() {
    const mem = h?.memory?.memory_mb ?? h?.memory_mb ?? 0;
    const msgs = document.querySelectorAll("#thread .msg").length;
    const tools = document.querySelectorAll("#thread .tl-row").length;
    const streams = document.querySelectorAll("#thread .sr-row").length;
    const errs = document.querySelectorAll("#thread .is-err, #thread .err").length;
    left.textContent = [
      "[POOL]", `${h?.coverage?.configured_endpoints ?? "?"} endpoints`,
      `${h?.coverage?.catalog_tuples ?? "?"} tuples`,
      `chat ${h?.coverage?.chat_endpoints ?? "?"}`, `img ${h?.coverage?.image_endpoints ?? "?"}`,
      `tools ${h?.coverage?.tool_endpoints ?? "?"}`, "",
      "[CACHE]", `hit ${h?.cache?.hits ?? 0}`, `miss ${h?.cache?.misses ?? 0}`,
      gauge(h?.cache?.hits ?? 0, (h?.cache?.hits ?? 0) + (h?.cache?.misses ?? 0)),
      `${Math.round((h?.cache?.bytesServed ?? 0) / 1024)}KB served`,
      `entries ${h?.cache?.entries ?? 0}`, "",
      "[THREAD]", `${msgs} msgs`, `${tools} tool rows`, `${streams} streams`, `${errs} errors`, "",
      "[AUTH]", h?.security?.auth_enabled ? "on" : "off",
      "[ADMIN]", h?.security?.admin_guard_enabled ? "guarded" : "open",
      "[MODE]", document.querySelector("[data-mode].on")?.textContent?.trim() ?? "auto", "",
      "[BUGS/ERRORS]", ...[...document.querySelectorAll("#thread .is-err, #thread .err, #thread .sr-row.is-err")]
        .slice(-6).map((n) => "✗ " + (n.textContent || "").trim().slice(0, 42)),
      document.querySelectorAll("#thread .is-err").length ? "" : "none visible", "",
      "[HISTORY]", ...[...document.querySelectorAll("#thread .msg")].slice(-5)
        .map((n) => (n.classList.contains("user") ? "> " : "$ ") + (n.textContent || "").trim().slice(0, 40)),
    ].join("\n");
    const perf = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : "?";
    right.textContent = [
      "[HOST]", `rss ${mem}MB`, gauge(mem, 512), `heap ${h?.heap_mb ?? "?"}MB`,
      `headroom ${512 - mem}MB`, `up ${Math.floor((h?.uptime_s ?? 0) / 60)}m`,
      h?.memory?.level ?? "", `governor ${h?.memory?.governor ?? "armed"}`, "",
      "[CLIENT]", `js heap ${perf}MB`, `${innerWidth}×${innerHeight}`, `dpr ${devicePixelRatio}`,
      navigator.onLine ? "online" : "offline",
      `${navigator.hardwareConcurrency ?? "?"} cores`, "",
      "[SESSION]", `${msgs} msgs`, new Date().toLocaleTimeString(),
      `scroll ${Math.round(scrollY)}px`,
      `focus ${document.activeElement?.id || document.activeElement?.tagName || "-"}`, "",
      "[STATE]", document.hidden ? "hidden" : "visible",
      `tick ${tick}`, `health ${h ? "ok" : "?"}`,
    ].join("\n");
    const fields = [
      `mem ${mem}/512MB ${gauge(mem, 512, 20)}`,
      `pool ${h?.coverage?.configured_endpoints ?? "?"}ep · ${h?.coverage?.catalog_tuples ?? "?"} tuples`,
      `cache hit ${h?.cache?.hits ?? 0} miss ${h?.cache?.misses ?? 0}`,
      `uptime ${Math.floor((h?.uptime_s ?? 0) / 3600)}h${Math.floor(((h?.uptime_s ?? 0) % 3600) / 60)}m · heap ${h?.heap_mb ?? "?"}MB`,
      `${msgs} messages in thread`,
    ];
    top.textContent = "▸ " + fields[tick % fields.length] + "  ·  " + fields[(tick + 1) % fields.length];
  }
  async function refresh() { try { h = await (await fetch("/health?lite=1")).json(); } catch { /* keep */ } paint(); }
  setInterval(() => { tick++; paint(); }, 3000);
  setInterval(refresh, 20000);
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
    bottom.textContent = `rows ${rows} · ${new Date().toISOString()} · ${location.pathname} · ua ${navigator.userAgent.slice(0, 60)} · lang ${navigator.language} · tz ${Intl.DateTimeFormat().resolvedOptions().timeZone} · page ${page}`;
  }, 2000);
})();
// Density layer 3: background data columns behind everything.
(function density3() {
  const bg = document.createElement("div");
  bg.id = "cli-databg";
  document.body.prepend(bg);
  setInterval(() => {
    const msgs = [...document.querySelectorAll("#thread .msg")];
    const lines = msgs.slice(-40).map((n, i) =>
      `${String(i).padStart(2, "0")} ${n.classList.contains("user") ? "USR" : "AST"} ${(n.textContent || "").length}ch ${(n.textContent || "").trim().slice(0, 90)}`);
    bg.textContent = lines.join("\n");
  }, 3000);
})();
