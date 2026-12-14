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
  function onFrame(k, frame) {
    if (!frame || frame.type !== "stream_attempt" || !frame.attempt_id) return null;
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
  function setSpan(span, text) {
    if (span.textContent === text) return;
    span.textContent = text;
    span.classList.remove("sr-fresh");
    void span.offsetWidth; // restart animation
    span.classList.add("sr-fresh");
  }

  function paint(el, m, k) {
    const rows = k?.streamRows ?? [];
    let box = el.querySelector(":scope > .stream-rows");
    if (!rows.length) { if (box) box.hidden = true; return; }
    if (!box) {
      box = document.createElement("div");
      box.className = "stream-rows";
      box.setAttribute("aria-label", "Provider streams");
      const meta = el.querySelector(":scope > .meta");
      if (meta) meta.after(box); else el.prepend(box);
    }
    box.hidden = false;
    const seen = new Set();
    for (const row of rows) {
      seen.add(row.id);
      let node = [...box.children].find((n) => n.dataset.sr === row.id);
      if (!node) {
        node = document.createElement("div");
        node.className = "sr-row";
        node.dataset.sr = row.id;
        node.innerHTML =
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
      node.classList.toggle("sr-dim", row.state === "failed" || row.state === "lost" || row.state === "aborted");
      node.title = `${row.provider} · ${row.model} · ${row.state}${row.kind ? ` (${row.kind})` : ""}`;
      const { relativePath, name } = nameParts(row, m, k);
      setSpan(node.querySelector(".sr-provider"), `${row.provider} `);
      setSpan(node.querySelector(".sr-head"), row.head ?? "");
      setSpan(node.querySelector(".sr-tail"), row.tail ?? "");
      setSpan(node.querySelector(".sr-name"), `${relativePath}${name}`);
      setSpan(node.querySelector(".sr-count"), `:(${row.chars ?? 0})`);
      const outcome = row.state === "winner" ? " ✓"
        : row.state === "failed" ? ` ✗ ${row.kind || "failed"}`
        : row.state === "lost" ? ` ✗ ${row.kind || "aborted"}`
        : row.state === "aborted" ? " ✗ aborted" : "";
      setSpan(node.querySelector(".sr-outcome"), outcome);
    }
    for (const node of [...box.children]) {
      if (!seen.has(node.dataset.sr)) node.remove();
    }
  }

  return { format, nameParts, fileTarget, onFrame, paint };
})();
