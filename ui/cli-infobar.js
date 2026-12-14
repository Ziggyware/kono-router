// Integrated system information (user Dec 14): a proper in-layout
// panel above the composer — grid of live fields, no floating text.
(function infobar() {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  const bar = document.createElement("div");
  bar.id = "cli-infobar";
  composer.before(bar);
  let h = null;
  const cell = (k, v, cls = "") => `<div class="ib-cell ${cls}"><span class="ib-k">${k}</span><span class="ib-v">${v}</span></div>`;
  function paint() {
    const mem = h?.memory?.memory_mb ?? h?.memory_mb ?? 0;
    const msgs = document.querySelectorAll("#thread .msg").length;
    const tools = document.querySelectorAll("#thread .tl-row").length;
    const errs = document.querySelectorAll("#thread .is-err").length;
    bar.innerHTML =
      cell("HOST", `${mem}MB / 512`) +
      cell("HEAP", `${h?.heap_mb ?? "?"}MB`) +
      cell("POOL", `${h?.coverage?.configured_endpoints ?? "?"} ep`) +
      cell("CACHE", `${h?.cache?.hits ?? 0} hit · ${h?.cache?.misses ?? 0} miss`) +
      cell("THREAD", `${msgs} msgs · ${tools} tools`) +
      cell("ERRORS", errs, errs ? "ib-err" : "") +
      cell("UPTIME", `${Math.floor((h?.uptime_s ?? 0) / 60)}m`) +
      cell("TIME", new Date().toLocaleTimeString());
  }
  async function refresh() { try { h = await (await fetch("/health?lite=1")).json(); } catch { /* keep */ } paint(); }
  setInterval(paint, 3000);
  setInterval(refresh, 20000);
  refresh();
})();
