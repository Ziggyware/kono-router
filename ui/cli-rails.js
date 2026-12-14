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
    left.textContent = [
      "[POOL]", `${h?.coverage?.configured_endpoints ?? "?"} endpoints`,
      `${h?.coverage?.catalog_tuples ?? "?"} tuples`, "",
      "[CACHE]", `hit ${h?.cache?.hits ?? 0}`, `miss ${h?.cache?.misses ?? 0}`,
      gauge(h?.cache?.hits ?? 0, (h?.cache?.hits ?? 0) + (h?.cache?.misses ?? 0)),
      `${Math.round((h?.cache?.bytesServed ?? 0) / 1024)}KB served`, "",
      "[AUTH]", h?.security?.auth_enabled ? "on" : "off",
      "[ADMIN]", h?.security?.admin_guard_enabled ? "guarded" : "open",
    ].join("\n");
    right.textContent = [
      "[HOST]", `rss ${mem}MB`, gauge(mem, 512), `heap ${h?.heap_mb ?? "?"}MB`,
      `up ${Math.floor((h?.uptime_s ?? 0) / 60)}m`, h?.memory?.level ?? "", "",
      "[SESSION]", `${msgs} msgs`, new Date().toLocaleTimeString(),
      navigator.onLine ? "online" : "offline", "",
      "[VIEW]", `${innerWidth}×${innerHeight}`, `dpr ${devicePixelRatio}`,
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
