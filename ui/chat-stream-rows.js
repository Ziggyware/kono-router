// Per-provider stream rows, live during chat streaming.
//
// One row per hedged/failover attempt, exact user format:
//   "${first_8} ... ${latest_24}    ${relative_path}${name}:(${total})"
// name is the filename for file-related requests (relative_path shown);
// otherwise a single-word request descriptor and no relative_path.
// Values that differ from the previous frame start pastel and fade to
// the solid base color as the information solidifies (CSS animation
// .sr-fresh, restarted per change; prefers-reduced-motion disables it).
//
// Data arrives as kono stream_attempt frames (routes/chat/
// stream-attempt.ts): provider, model, state, chars, head (first 8),
// tail (latest 24), descriptor, failure kind. Rows are keyed by
// attempt_id and updated in place — no innerHTML rebuild per chunk.
const StreamRows = (() => {
  const FILE_TOOL = /^(fs_|workspace_|editor_)/;
  const PATH_KEYS = ["path", "file", "filename", "relative_path", "target"];

  // Latest file path named by a streamed/executed tool call, if any.
  function fileTarget(m, k) {
    const calls = [];
    for (const t of m?.tool_calls ?? []) calls.push({ name: t.function?.name, args: t.function?.arguments });
    for (const t of k?.executed ?? []) calls.push({ name: t.name ?? t.tool, args: t.arguments });
    for (let i = calls.length - 1; i >= 0; i--) {
      const c = calls[i];
      if (!c.name || !FILE_TOOL.test(c.name)) continue;
      let args = c.args;
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { continue; } }
      if (!args || typeof args !== "object") continue;
      for (const key of PATH_KEYS) {
        const v = args[key];
        if (typeof v === "string" && v.trim()) return v.trim().replace(/\\/g, "/");
      }
    }
    return "";
  }

  // { relativePath, name } for the row: filename + dir for file
  // requests; single descriptor word and no path otherwise.
  function nameParts(row, m, k) {
    const target = fileTarget(m, k);
    if (target) {
      const slash = target.lastIndexOf("/");
      return slash >= 0
        ? { relativePath: target.slice(0, slash + 1), name: target.slice(slash + 1) }
        : { relativePath: "", name: target };
    }
    const word = String(row.descriptor || "chat").trim().split(/\s+/)[0] || "chat";
    return { relativePath: "", name: word };
  }

  function format(row, m, k) {
    const { relativePath, name } = nameParts(row, m, k);
    return `${row.head ?? ""} ... ${row.tail ?? ""}    ${relativePath}${name}:(${row.chars ?? 0})`;
  }

  // Upsert one stream_attempt frame into k.streamRows. Counts/snippets
  // never regress: a hedge "won" frame (0 chars) must not erase the
  // tracker progress already shown for the same attempt.
  function onFrames(k, frames) {
    const out = [];
    for (const frame of frames ?? []) { const r = onFrame(k, frame); if (r !== null) out.push(r); }
    return out.length ? out[out.length - 1] : null;
  }

  function onFrame(k, frame) {
    if (!frame) return null;
    if (frame.type === "stream_attempt_batch" && Array.isArray(frame.attempts)) return onFrames(k, frame.attempts);
    if (frame.type !== "stream_attempt" || !frame.attempt_id) return null;
    k.streamRows ??= [];
    let row = k.streamRows.find((r) => r.id === frame.attempt_id);
    if (!row) {
      row = { id: frame.attempt_id, chars: 0, head: "", tail: "" };
      k.streamRows.push(row);
      if (k.streamRows.length > 64) k.streamRows.splice(0, k.streamRows.length - 64);
    }
    row.provider = frame.provider ?? row.provider ?? "";
    row.model = frame.model ?? row.model ?? "";
    row.state = frame.state ?? row.state ?? "running";
    row.round = frame.round ?? row.round ?? 0;
    row.descriptor = frame.descriptor ?? row.descriptor ?? "chat";
    if (frame.kind) row.kind = frame.kind;
    if (frame.tested_at) row.testedAt = frame.tested_at;
    else if (isFailure(row)) row.testedAt ??= new Date().toISOString();
    if ((frame.chars ?? 0) >= (row.chars ?? 0)) {
      row.chars = frame.chars ?? row.chars;
      if (frame.head) row.head = String(frame.head).slice(0, 8);
      if (frame.tail) row.tail = String(frame.tail).slice(-24);
    }
    return row;
  }

  function hueFor(row) {
    const s = `${row.provider}/${row.model}`;
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
    return h;
  }

  // Set a span's text; if it changed since last frame, restart the
  // pastel -> solid fade. Unchanged spans keep their settled color.
  // Only data-receiving values change color (user Dec 14 15:24 CST):
  // head/tail/count pastel-fade on change; provider name and outcome
  // (✗ auth/credits/…) stay static — a failure is not data arriving.
  function setSpan(span, text, isData = false) {
    if (span.textContent === text) return;
    span.textContent = text;
    if (!isData) return;
    span.classList.remove("sr-fresh");
    void span.offsetWidth; // restart animation
    span.classList.add("sr-fresh");
  }

  // Attention budget: failures are summarized, not enumerated. Only the
  // winner (or the leading live stream) gets a full row; every failed/
  // lost/aborted attempt folds into one collapsed summary row that
  // expands on tap. 14 attempts read as 2 rows, not 14.
  function failureSummary(rows) {
    const counts = new Map();
    for (const r of rows) {
      const kind = r.kind || (r.state === "aborted" ? "aborted" : "failed");
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    const parts = [...counts.entries()].sort((a, b) => b[1] - a[1])
      .map(([kind, n]) => (n > 1 ? `${kind}×${n}` : kind));
    return `${rows.length} provider${rows.length === 1 ? "" : "s"} failed (${parts.join(", ")})`;
  }
  const isFailure = (r) => r.state === "failed" || r.state === "lost" || r.state === "aborted";

  function paintRow(box, row, m, k) {
    let node = [...box.children].find((n) => n.dataset.sr === row.id);
    if (!node) {
      node = document.createElement("div");
      node.className = "sr-row";
      node.dataset.sr = row.id;
      node.innerHTML =
        `<span class="sr-chev" aria-hidden="true">▸</span>` +
        `<span class="sr-provider"></span>` +
        `<span class="sr-val sr-head"></span><span class="sr-sep"> ... </span>` +
        `<span class="sr-val sr-tail"></span><span class="sr-sep">    </span>` +
        `<span class="sr-val sr-name"></span><span class="sr-val sr-count"></span>` +
        `<span class="sr-outcome"></span>`;
      box.appendChild(node);
    }
    node.style.setProperty("--sr-pastel", `hsl(${hueFor(row)} 90% 80%)`);
    node.dataset.state = row.state;
    node.classList.toggle("sr-winner", row.state === "winner");
    node.classList.toggle("sr-dim", isFailure(row));
    node.title = `${row.provider} · ${row.model} · ${row.state}${row.kind ? ` (${row.kind})` : ""}`;
    const { relativePath, name } = nameParts(row, m, k);
    setSpan(node.querySelector(".sr-provider"), `${row.provider} `);
    setSpan(node.querySelector(".sr-head"), row.head ?? "", true);
    setSpan(node.querySelector(".sr-tail"), row.tail ?? "", true);
    setSpan(node.querySelector(".sr-name"), `${relativePath}${name}`);
    setSpan(node.querySelector(".sr-count"), `:(${row.chars ?? 0})`, (row.chars ?? 0) > 0);
    const when = row.testedAt ? ` — tested ${new Date(row.testedAt).toLocaleString()}` : "";
    const outcome = row.state === "winner" ? " ✓"
      : row.state === "failed" ? ` ✗ ${row.kind || "failed"}${when}`
      : row.state === "lost" ? ` ✗ ${row.kind || "aborted"}${when}`
      : row.state === "aborted" ? ` ✗ aborted${when}` : "";
    setSpan(node.querySelector(".sr-outcome"), outcome);
    return node;
  }

  function paint(el, m, k) {
    const rows = k?.streamRows ?? [];
    let fold = el.querySelector(":scope > .sr-fold");
    let box = fold ? fold.querySelector(".stream-rows") : el.querySelector(":scope > .stream-rows");
    if (!rows.length) { if (fold) fold.hidden = true; if (box) box.hidden = true; return; }
    if (!fold) {
      // Backend stream-attempt churn is machinery (user Dec 21): the
      // rows live inside a collapsed routing-details fold; the live
      // strip (ui/chat-live-strip.js) is the primary live display.
      fold = document.createElement("details");
      fold.className = "sr-fold";
      const sum = document.createElement("summary");
      sum.className = "sr-fold-sum";
      fold.appendChild(sum);
      if (!box) {
        box = document.createElement("div");
        box.className = "stream-rows";
        box.setAttribute("aria-label", "Provider streams");
      }
      fold.appendChild(box);
      const strip = el.querySelector(":scope > .live-strip") ?? el.querySelector(":scope > .meta");
      if (strip) strip.after(fold); else el.prepend(fold);
    }
    fold.hidden = false;
    box.hidden = false;
    const failures = rows.filter(isFailure);
    const live = rows.filter((r) => !isFailure(r));
    fold.querySelector(".sr-fold-sum").textContent =
      `routing details · ${rows.length} attempt${rows.length === 1 ? "" : "s"}${failures.length ? ` · ${failureSummary(failures)}` : ""}`;
    // One signal row: the winner if decided, else the stream furthest
    // along. Other live racers are machinery until one wins.
    const signal = live.find((r) => r.state === "winner")
      ?? [...live].sort((a, b) => (b.chars ?? 0) - (a.chars ?? 0))[0]
      ?? null;
    // All providers failed: display every provider tested, no tap needed.
    const expanded = box.dataset.srExpanded === "1" || (!signal && failures.length > 0);
    const visible = new Set();
    if (signal) visible.add(paintRow(box, signal, m, k).dataset.sr);
    // Collapsed failure summary (expandable). Only when failures exist
    // and there is a signal row to protect; if everything failed, the
    // summary IS the signal and stays expandable the same way.
    let summary = box.querySelector(":scope > .sr-summary");
    if (failures.length) {
      if (!summary) {
        summary = document.createElement("div");
        summary.className = "sr-summary";
        summary.setAttribute("role", "button");
        summary.tabIndex = 0;
        summary.addEventListener("click", () => {
          box.dataset.srExpanded = box.dataset.srExpanded === "1" ? "" : "1";
          paint(el, m, k);
        });
        box.appendChild(summary);
      }
      summary.setAttribute("aria-expanded", String(expanded));
      summary.textContent = `${expanded ? "▾" : "▸"} ${failureSummary(failures)}`;
      summary.hidden = false;
      if (expanded) for (const row of failures) visible.add(paintRow(box, row, m, k).dataset.sr);
    } else if (summary) summary.hidden = true;
    for (const node of [...box.children]) {
      if (node.classList.contains("sr-summary")) continue;
      if (!visible.has(node.dataset.sr)) node.remove();
    }
    // Signal first, summary under it, expanded failures last.
    if (signal) {
      const node = box.querySelector(`[data-sr="${signal.id}"]`);
      if (node && box.firstChild !== node) box.prepend(node);
    }
    if (summary && !summary.hidden && signal) summary.after(...[...box.children].filter((n) => n.classList.contains("sr-dim")));
  }

  return { format, nameParts, fileTarget, onFrame, paint, failureSummary };
})();
