// Integrated system information (user Dec 14): a proper in-layout
// panel above the composer — grid of live fields, no floating text.
(function infobar() {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  const bar = document.createElement("div");
  bar.id = "cli-infobar";
  composer.prepend(bar);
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
      cell("EMBED", typeof embedHealthText === "function" ? embedHealthText(h).text.replace(/^embed /, "") : "?",
        typeof embedHealthText === "function" && embedHealthText(h).ok === false ? "ib-err" : "") +
      cell("CACHE", `${h?.cache?.hits ?? 0} hit · ${h?.cache?.misses ?? 0} miss`) +
      cell("THREAD", `${msgs} msgs · ${tools} tools`) +
      cell("ERRORS", errs, errs ? "ib-err" : "") +
      cell("HEADROOM", `${512 - mem}MB`);
  }
  async function refresh() { try { h = (await globalThis.konoHealth()) ?? h; } catch { /* keep */ } paint(); }
  setInterval(paint, 3000);
  setInterval(() => { if (!document.hidden) refresh(); }, 20000);
  refresh();
})();
