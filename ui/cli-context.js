// Chat-context background (user Dec 14): visual rotating views behind
// the thread — strata blocks per message (size=tokens, color=role),
// composition bars, churn flashes on add/remove.
(function cliContext() {
  const thread = document.querySelector("#thread");
  if (!thread) return;
  const bg = document.createElement("canvas");
  bg.id = "cli-context";
  bg.setAttribute("aria-hidden", "true");
  thread.before(bg);
  const label = document.createElement("div");
  label.id = "cli-context-label";
  thread.before(label);
  const COLORS = { user: "#7ee787", assistant: "#79c0ff", tool: "#d2a8ff", system: "#ffa657" };
  let view = 0, prevTotal = null, flash = 0, flashColor = "#7ee787";
  // Full conversation weight: text + reasoning + tool payloads (the old
  // content-only estimate read far low on tool-heavy turns).
  const est = (m) => Math.ceil((
    (typeof m?.content === "string" ? m.content.length : JSON.stringify(m?.content ?? "").length) +
    (typeof m?.reasoning_content === "string" ? m.reasoning_content.length : 0) +
    (Array.isArray(m?.tool_calls) && m.tool_calls.length ? JSON.stringify(m.tool_calls).length : 0)
  ) / 4);
  function draw() {
    const msgs = globalThis.conv?.messages ?? [];
    const total = msgs.reduce((a, m) => a + est(m), 0);
    if (prevTotal !== null && total !== prevTotal) { flash = 1; flashColor = total > prevTotal ? "#7ee787" : "#f85149"; }
    prevTotal = total;
    const r = thread.getBoundingClientRect();
    bg.width = Math.max(300, r.width); bg.height = Math.max(300, r.height);
    const ctx = bg.getContext("2d");
    if (!ctx) return; // canvas unavailable (headless/jsdom): no strata, no crash
    ctx.clearRect(0, 0, bg.width, bg.height);
    const names = ["CONTEXT STRATA", "CONTEXT COMPOSITION", "CONTEXT CHURN"];
    label.textContent = `[${names[view % 3]}] ${msgs.length} msgs · ~${total}t`;
    if (view % 3 === 0) {
      // Strata: one block per message, height by tokens, stacked.
      let y = bg.height;
      for (const m of msgs.slice(-80)) {
        const h = Math.max(2, Math.min(60, est(m) / 40));
        y -= h + 1;
        if (y < 0) break;
        ctx.fillStyle = COLORS[m.role] || COLORS.system;
        ctx.globalAlpha = 0.5;
        ctx.fillRect(0, y, bg.width * Math.min(1, est(m) / 4000 + 0.15), h);
      }
    } else if (view % 3 === 1) {
      const by = {};
      for (const m of msgs) by[m.role] = (by[m.role] || 0) + est(m);
      let x = 0;
      for (const [role, v] of Object.entries(by)) {
        const w = bg.width * (v / Math.max(1, total));
        ctx.fillStyle = COLORS[role] || COLORS.system;
        ctx.globalAlpha = 0.45;
        ctx.fillRect(x, bg.height * 0.55, w, bg.height * 0.3);
        ctx.globalAlpha = 0.9; ctx.fillStyle = "#e8eaed";
        ctx.font = "12px monospace";
        ctx.fillText(`${role} ${v}t`, x + 6, bg.height * 0.55 - 8);
        x += w;
      }
    } else {
      ctx.globalAlpha = 0.25 + flash * 0.6;
      ctx.fillStyle = flashColor;
      const h = bg.height * Math.min(1, total / 128000);
      ctx.fillRect(0, bg.height - h, bg.width, h);
      ctx.globalAlpha = 0.9; ctx.fillStyle = "#e8eaed"; ctx.font = "14px monospace";
      ctx.fillText(`${total}t / 128k window`, 12, bg.height - h - 10);
    }
    ctx.globalAlpha = 1;
    if (flash > 0) flash = Math.max(0, flash - 0.08);
  }
  setInterval(() => { if (!document.hidden) { view++; draw(); } }, 8000);
  setInterval(draw, 900);
  draw();
})();
