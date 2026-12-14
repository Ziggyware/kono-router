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
