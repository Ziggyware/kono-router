// Per-message margin metadata + header health dot (integrated info).
(function meta() {
  const dot = document.createElement("span");
  dot.id = "cli-health-dot";
  dot.title = "host health";
  // Inside the actions cluster, not as a bare last header child:
  // header padding is 0 (flush layers), so a trailing header child
  // sat flush against the viewport edge and read as clipped.
  document.querySelector(".hactions, header, .topbar, nav")?.append(dot);
  let healthFails = 0;
  async function health() {
    try {
      const h = await globalThis.konoHealth(); if (!h) return;
      healthFails = 0;
      const mem = h?.memory?.memory_mb ?? h?.memory_mb ?? 0;
      dot.style.background = mem > 400 ? "#f85149" : mem > 300 ? "#ffa657" : "#7ee787";
      dot.title = `${mem}MB · ${h?.coverage?.configured_endpoints ?? "?"} endpoints`;
    } catch { if (++healthFails >= 3) dot.style.background = "#f85149"; }
  }
  setInterval(() => { if (!document.hidden) health(); }, 20000); health();
  setInterval(() => {
    document.querySelectorAll("#thread .msg:not([data-meta])").forEach((m) => {
      m.dataset.meta = "1";
      const s = document.createElement("span");
      s.className = "msg-meta";
      s.textContent = `${(m.textContent || "").length} ch`;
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
      c.textContent = `${(r.textContent || "").length} ch`;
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
    const errs = document.querySelectorAll("#thread .is-err").length;
    el.textContent = stop ? `● transmitting · rows ${rows.length} · errors ${errs} · ${(last?.textContent || "").trim().slice(0, 120)}` : "";
    el.classList.toggle("live", Boolean(stop));
  }, 800);
})();
setInterval(() => document.querySelectorAll("#thread .msg .body").forEach((b) => {
  if (!(b.textContent || "").trim()) b.style.display = "none";
}), 1000);
// Novel: message pin on double-click.
document.addEventListener("dblclick", (e) => {
  const m = e.target.closest?.("#thread .msg");
  if (m) m.classList.toggle("pinned");
});
setInterval(() => document.querySelectorAll("body *").forEach((el) => {
  if (el.children.length === 0 && /building/i.test(el.textContent || "") && el.textContent.length < 30)
    el.closest("div,span,button")?.style.setProperty("display", "none", "important");
}), 1000);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const id = e.target.id || "";
  if (/key|secret|admin|password/i.test(id)) {
    e.preventDefault();
    document.querySelector("#tp-admin-save, [id*='save']")?.click();
  }
});
document.addEventListener("input", (e) => {
  if (e.target.tagName === "TEXTAREA") {
    e.target.style.height = "auto";
    e.target.style.height = Math.min(e.target.scrollHeight, innerHeight * 0.6) + "px";
  }
});
setInterval(() => document.querySelectorAll("small,span,div").forEach((el) => {
  // Only the chat subtitle. This used to also match /endpoints$/,
  // which hid the #conn label ("host · N endpoints") every 800ms
  // and left the connection button as a bare, unexplained dot.
  if (/^Your conversation workspace$/.test((el.textContent||"").trim()) && el.children.length===0)
    el.style.display = "none";
}), 800);
setInterval(() => document.querySelectorAll("body *").forEach((el) => {
  if (/Saving status/.test(el.textContent||"") && el.children.length < 3)
    el.style.display = "none";
}), 500);
setInterval(() => {
  const seen = new Set();
  document.querySelectorAll("#wsp button").forEach((b) => {
    const t = (b.textContent||"").trim();
    if ((t === "Code" || t === "Preview") && !b.querySelector("svg")) b.style.display = "none";
  });
}, 800);
setInterval(() => document.querySelectorAll("details,div").forEach((el) => {
  if (/Pixel diagnostics/.test(el.textContent||"") && el.children.length < 5) el.style.display = "none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp button").forEach((b) => {
  if ((b.textContent||"").trim() === "Inspect") b.childNodes.forEach((n) => { if (n.nodeType === 3) n.textContent = ""; });
}), 800);
setInterval(() => document.querySelectorAll("#wsp button").forEach((b) => {
  if (/^(Agent|Files|Code|Preview|Console|Tools|Inspect)$/.test((b.textContent||"").trim()))
    b.childNodes.forEach((n) => { if (n.nodeType === 3) n.textContent = ""; });
}), 800);
setInterval(() => document.querySelectorAll("#wsp p, #wsp h1, #wsp h2, #wsp h3").forEach((el) => {
  if (/workspace is live|agent just ran|watch the agent|planning your project/i.test(el.textContent||"")) el.style.display = "none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => {
  if (/workspace running task/i.test(el.textContent||"") && el.children.length < 3) el.style.display = "none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp button *").forEach((el) => {
  if (/^(Agent|Files|Code|Preview|Console|Tools|Inspect)/.test((el.textContent||"").trim()) && el.children.length===0) el.style.display="none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => {
  if (/^WORKSPACE$/i.test((el.textContent||"").trim()) && el.children.length===0) el.style.display="none";
}), 800);
setInterval(() => document.querySelectorAll("#wsp *").forEach((el) => {
  if (/workspace/i.test(el.textContent||"") && el.children.length===0 && el.textContent.length<20) el.style.display="none";
}), 800);
