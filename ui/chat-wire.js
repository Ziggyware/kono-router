// Chat wire: what was sent to and received from the server, readable as
// it streams. Every chat request opens one attempt entry on the
// message's wire record. The received side has two layers (user Dec 21 —
// the raw SSE dump was unreadable):
//   · streamed data — the model's text (content + reasoning) as it
//     arrives, in real time; tool-call requests and a compact router log
//     (rounds, attempts, state changes) beside it, one line each, with
//     keepalive/trace comments folded into a counter;
//   · raw stream — the bytes exactly as transmitted, in a nested fold,
//     one pane carrying the full text once, capped at 2 MiB.
// Each transmission is displayed once — retries and tool rounds append
// new numbered attempts, never re-render an old one. Panes scroll so
// every character is reachable; the section itself is folded by default
// so the compact chat view stays compact.
// Loaded before ui/chat-render.js (paint() calls ChatWire.paint at runtime);
// classic script, exposes konoWire (recorder, used by ui/core.js chatRequest)
// and ChatWire (renderer).
// ---- chat wire (request/response transmission view) ----
(function () {
  const RECV_CAP = 2 * 1024 * 1024;
  const SENT_CAP = 256 * 1024;
  const DATA_CAP = 512 * 1024;
  const LINE_CAP = 300;
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const kbytes = (n) => n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + " MB" : n >= 1024 ? (n / 1024).toFixed(1) + " kB" : n + " B";

  function open(meta) {
    if (!meta || typeof meta !== "object") return makeSink({ attempts: [] });
    if (meta.wire && Array.isArray(meta.wire.attempts)) return makeSink(meta.wire);
    const rec = { attempts: [], done: false };
    meta.wire = rec;
    return makeSink(rec);
  }

  // ---- received-side parsing (data + compact router log) ----
  const txt = (v) => typeof v === "string" ? v
    : Array.isArray(v) ? v.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("") : "";

  function pushLine(a, kind, text) {
    const p = a.parsed;
    const last = p.lines[p.lines.length - 1];
    if (last && last.kind === kind && last.text === text) { last.n = (last.n ?? 1) + 1; return; }
    p.lines.push({ kind, text, n: 1 });
    if (p.lines.length > LINE_CAP) p.lines.splice(0, p.lines.length - LINE_CAP);
    if (!p.dropped && p.lines.length === LINE_CAP) p.dropped = true;
  }

  // One line per live entity (stream attempt, tool round), updated in
  // place — progress chatter never fans out into an unreadable wall.
  function upsertLine(a, kind, key, text) {
    const p = a.parsed;
    let line = p.lines.find((l) => l.key === key);
    if (!line) { line = { kind, key, text, n: 1 }; p.lines.push(line); }
    else line.text = text;
    if (p.lines.length > LINE_CAP) p.lines.splice(0, p.lines.length - LINE_CAP);
    return line;
  }

  function parseLine(a, line) {
    const p = a.parsed;
    if (!line) return;
    if (line.startsWith(":")) { p.hb += 1; return; } // keepalive / trace comments
    if (!line.startsWith("data:")) return; // event:, id:, retry: — machinery
    const payload = line.slice(5).replace(/^ /, "");
    if (payload === "[DONE]") { p.done = true; return; }
    let j;
    try { j = JSON.parse(payload); } catch { pushLine(a, "sys", payload.slice(0, 120)); return; }
    if (!j || typeof j !== "object") return;
    const d = j.choices?.[0]?.delta;
    const content = txt(d?.content), reasoning = txt(d?.reasoning_content);
    if (content || reasoning) {
      if (p.data.length < DATA_CAP) p.data += content + reasoning;
      return;
    }
    if (Array.isArray(d?.tool_calls)) {
      for (const t of d.tool_calls) {
        if (!t || typeof t !== "object" || !Number.isInteger(t.index) || t.index < 0 || t.index >= 64) continue;
        const c = a.toolCalls[t.index] ??= { name: "", args: "" };
        if (typeof t.function?.name === "string") c.name += t.function.name;
        if (typeof t.function?.arguments === "string") c.args += t.function.arguments;
      }
      for (const [idx, c] of Object.entries(a.toolCalls)) {
        const args = c.args.length > 160 ? c.args.slice(0, 160) + "…" : c.args;
        upsertLine(a, "tool", `call-${idx}`, `→ ${c.name || "(unnamed)"}${args ? ` ${args}` : ""}`);
      }
      return;
    }
    const k = j.kono;
    if (k && typeof k === "object") {
      const type = typeof k.type === "string" ? k.type : "";
      const renderAttempt = (f) => {
        const who = [f.provider, f.model].filter(Boolean).join(" / ");
        upsertLine(a, "stream", f.attempt_id ?? `s${p.lines.length}`,
          `stream${who ? ` · ${who}` : ""}${f.state ? ` · ${f.state}` : ""}${f.chars ? ` · ${Number(f.chars).toLocaleString("en-US")} chars` : ""}`);
      };
      if (type === "stream_attempt_batch" && Array.isArray(k.attempts)) {
        for (const f of k.attempts) renderAttempt(f);
        return;
      }
      if (type === "stream_attempt") {
        renderAttempt(k);
        return;
      }
      if (type === "tool_round") {
        const names = (k.tools ?? []).map((t) => `${t.name}${t.status === "running" ? " …" : t.ok === false ? " ✗" : ""}`).join(", ");
        upsertLine(a, "tool", `round-${k.round ?? "?"}`,
          `round ${k.round ?? "?"} · ${k.stage ?? ""}${names ? ` · ${names}` : ""}`);
        return;
      }
      if (type === "activity") {
        upsertLine(a, "router", "activity", `round ${k.round ?? 1} · ${k.stage ?? "streaming"}`);
        return;
      }
      if (type === "failover" || type === "continuation" || type === "build_gate") {
        pushLine(a, "router", `${type.replace(/_/g, " ")}${k.round ? ` · round ${k.round}` : ""}${k.message ? ` · ${k.message}` : ""}`);
        return;
      }
      if (type === "deadlines") {
        // Keepalive telemetry: one line, updated in place — never a
        // growing "deadlines ×N" tally (noise above the signal).
        const r = k.routing;
        const phase = r && r.phase_v2 ? ` · ${r.phase_v2}` : (r && r.phase ? ` · ${r.phase}` : "");
        const slo = r && r.slo_remaining_ms != null ? ` · first token ≤ ${Math.max(0, Math.ceil(r.slo_remaining_ms / 1000))}s` : "";
        upsertLine(a, "router", "deadlines", `deadlines${k.attempts != null ? ` · ${k.attempts} attempts` : ""}${phase}${slo}`);
        return;
      }
      if (type) { pushLine(a, "sys", `${type}${k.round ? ` · round ${k.round}` : ""}${k.status ? ` · ${k.status}` : ""}`); return; }
      // Type-less status heartbeats: run state + routing summary.
      const summary = k.routing?.summary ? String(k.routing.summary) : "";
      if (summary) {
        upsertLine(a, "router", "routing", `routing · ${k.attempts != null ? `${k.attempts} attempts · ` : ""}${summary}`);
        return;
      }
      if (k.run_state) {
        upsertLine(a, "router", "run", `run · ${k.run_state}${k.tool_rounds ? ` · round ${k.tool_rounds}` : ""}`);
        return;
      }
      return;
    }
    if (j.error) { pushLine(a, "sys", `error · ${String(j.error.message ?? "").slice(0, 160)}`); return; }
    if (j.choices?.[0]?.finish_reason) {
      upsertLine(a, "router", "finish", `finish · ${j.choices[0].finish_reason}`);
      return;
    }
  }

  // Feed newly appended raw text through the line parser (SSE is
  // line-oriented; partial lines wait in parseBuf for their newline).
  function parseAppend(a, text) {
    a.parseBuf = (a.parseBuf ?? "") + text;
    let nl;
    while ((nl = a.parseBuf.indexOf("\n")) >= 0) {
      const line = a.parseBuf.slice(0, nl).replace(/\r$/, "");
      a.parseBuf = a.parseBuf.slice(nl + 1);
      parseLine(a, line);
    }
  }

  function makeSink(rec) {
    let cur = null;
    const notify = () => { try { render(rec); } catch { /* display only */ } };
    return {
      sent(path, method, bodyJson) {
        const text = String(bodyJson ?? "");
        cur = {
          path: String(path ?? ""), method: String(method ?? "POST"),
          sent: text.length > SENT_CAP ? text.slice(0, SENT_CAP) + "\n…[wire view capped at 256 kB]" : text,
          sentTruncated: text.length > SENT_CAP,
          recv: "", status: 0, live: true, error: "", truncated: false,
          t0: Date.now(), decoder: new TextDecoder(),
          parsed: { data: "", lines: [], hb: 0, done: false }, parseBuf: "", toolCalls: {},
        };
        rec.attempts.push(cur);
        rec.done = false;
        notify();
      },
      status(code) {
        if (!cur) return;
        cur.status = Number(code) || 0;
        notify();
      },
      chunk(bytes) {
        if (!cur || !bytes) return;
        if (cur.recv.length >= RECV_CAP) {
          if (!cur.truncated) {
            cur.truncated = true;
            cur.recv += "\n…[wire view capped at 2 MiB — the message body still shows the full text]";
            notify();
          }
          return;
        }
        const text = cur.decoder.decode(bytes, { stream: true });
        cur.recv += text;
        parseAppend(cur, text);
        // Incremental append: panes follow the stream as it is
        // transmitted without re-rendering megabytes per chunk.
        const pre = cur.recvEl;
        if (pre) {
          pre.textContent = cur.recv;
          if (pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48) pre.scrollTop = pre.scrollHeight;
        }
        if (cur.dataEl) {
          cur.dataEl.textContent = cur.parsed.data;
          if (cur.dataEl.scrollHeight - cur.dataEl.scrollTop - cur.dataEl.clientHeight < 48) cur.dataEl.scrollTop = cur.dataEl.scrollHeight;
        }
        if (cur.linesEl) cur.linesEl.innerHTML = linesHtml(cur);
        const cap = cur.recvCapEl;
        if (cap) cap.textContent = kbytes(cur.recv.length) + (cur.live ? "" : "");
        notifyHead(rec);
      },
      done() {
        if (!cur) { rec.done = true; notify(); return; }
        const tail = cur.decoder.decode();
        if (tail) { cur.recv += tail; parseAppend(cur, tail); }
        cur.live = false;
        rec.done = true;
        notify();
      },
      fail(message) {
        if (cur) {
          const tail = cur.decoder.decode();
          if (tail) { cur.recv += tail; parseAppend(cur, tail); }
          cur.live = false;
          cur.error = String(message ?? "request failed").slice(0, 400);
        }
        rec.done = true;
        notify();
      },
    };
  }

  // Compact router/tool log lines: the system's own chatter, one line
  // per fact, with duplicates counted — never a raw JSON wall.
  function linesHtml(a) {
    const p = a.parsed;
    const parts = p.lines.map((l) => `<div class="wire-line wl-${l.kind}">${esc(l.text)}${l.n > 1 ? ` <span class="dim">×${l.n}</span>` : ""}</div>`);
    return parts.join("");
  }

  /** Pure HTML for the whole wire section (also the test seam). */
  function wireHtml(rec) {
    const attempts = rec?.attempts ?? [];
    if (!attempts.length) return "";
    const up = attempts.reduce((n, a) => n + a.sent.length, 0);
    const down = attempts.reduce((n, a) => n + a.recv.length, 0);
    const head = `wire · ${attempts.length} transmission${attempts.length === 1 ? "" : "s"} · ${esc(attempts[attempts.length - 1].path || "/v1/chat/completions")} · ${kbytes(up)} sent · ${kbytes(down)} received`;
    return `<summary aria-expanded="false"><span class="wire-chev" aria-hidden="true">▸</span><span>${head}</span></summary>` +
      attempts.map((a, i) => wireAttemptHtml(a, i, attempts.length)).join("");
  }

  function wireAttemptHtml(a, i, total) {
    const live = a.live ? ` <span class="wire-live">● receiving as transmitted</span>` : "";
    const err = a.error ? ` <span class="err">· ${esc(a.error)}</span>` : "";
    const n = total > 1 ? ` #${i + 1}` : "";
    const p = a.parsed ?? { data: "", lines: [], hb: 0 };
    const hb = p.hb ? ` · ${p.hb} idle comment${p.hb === 1 ? "" : "s"} hidden` : "";
    return `<div class="wire-attempt" data-attempt="${i + 1}">` +
      `<div class="wire-cap"><span class="wire-dir">→ sent${n}</span><span>${esc(a.method)} ${esc(a.path)}</span><span class="wire-size">· ${kbytes(a.sent.length)}</span>${a.sentTruncated ? ` <span class="dim">(truncated for display)</span>` : ""}</div>` +
      `<pre class="wire-pre wire-sent">${esc(a.sent)}</pre>` +
      `<div class="wire-cap"><span class="wire-dir">← received${n}</span>${a.status ? `<span>HTTP ${a.status}</span>` : ""}<span class="wire-size wire-recv-size">· ${kbytes(a.recv.length)}</span>${hb}${live}${err}</div>` +
      `<pre class="wire-pre wire-data">${esc(p.data)}</pre>` +
      `<div class="wire-lines">${linesHtml(a)}</div>` +
      `<details class="wire-raw"><summary>raw stream (as transmitted)</summary><pre class="wire-pre wire-recv">${esc(a.recv)}</pre></details>` +
      `</div>`;
  }

  /** One summary line, kept current without rebuilding the panes. */
  function notifyHead(rec) {
    const head = rec?.node?.querySelector?.("summary span:nth-child(2)");
    if (!head) return;
    const attempts = rec.attempts;
    const up = attempts.reduce((n, a) => n + a.sent.length, 0);
    const down = attempts.reduce((n, a) => n + a.recv.length, 0);
    head.textContent = `wire · ${attempts.length} transmission${attempts.length === 1 ? "" : "s"} · ${attempts[attempts.length - 1].path || "/v1/chat/completions"} · ${kbytes(up)} sent · ${kbytes(down)} received`;
  }

  /** Full render: builds the node on first sight, then updates in place
   *  (attempt count changed). Chunk growth never comes through here. */
  function render(rec) {
    const node = rec.node;
    if (!node) return;
    const openState = node.hasAttribute("open");
    node.innerHTML = wireHtml(rec);
    if (openState) node.setAttribute("open", "");
    // Bind live panes so chunk() appends without a re-render.
    const attempts = rec.attempts;
    const nodes = node.querySelectorAll(".wire-attempt");
    for (let i = 0; i < attempts.length && i < nodes.length; i++) {
      attempts[i].recvEl = nodes[i].querySelector(".wire-recv");
      attempts[i].recvCapEl = nodes[i].querySelector(".wire-recv-size");
      attempts[i].dataEl = nodes[i].querySelector(".wire-data");
      attempts[i].linesEl = nodes[i].querySelector(".wire-lines");
      if (attempts[i].recvEl) attempts[i].recvEl.textContent = attempts[i].recv;
      if (attempts[i].dataEl) attempts[i].dataEl.textContent = attempts[i].parsed?.data ?? "";
    }
  }

  /** paint() hook: ensure the wire section exists on the message card and
   *  reflects every transmission so far. Keyed — the folded/open state and
   *  scroll positions survive repaints. */
  function paint(el, m) {
    const rec = m?._m?.wire;
    if (!el) return;
    const doc = globalThis.document;
    let node = el.querySelector(":scope > details.wire");
    if (!rec || !rec.attempts.length) {
      if (node) node.remove();
      if (rec) rec.node = null;
      return;
    }
    if (!node) {
      node = doc.createElement("details");
      node.className = "wire";
      const foot = el.querySelector(":scope > .foot");
      if (foot) el.insertBefore(node, foot);
      else el.appendChild(node);
      node.addEventListener("toggle", () => {
        const chev = node.querySelector(".wire-chev");
        if (chev) chev.textContent = node.open ? "▾" : "▸";
        node.querySelector("summary")?.setAttribute("aria-expanded", String(node.open));
      });
    }
    const stale = node.childElementCount !== rec.attempts.length + (node.querySelector("summary") ? 1 : 0) ||
      node._wireHead !== wireHeadSig(rec);
    rec.node = node;
    if (stale) {
      node._wireHead = wireHeadSig(rec);
      render(rec);
    } else {
      for (const a of rec.attempts) {
        if (a.recvEl && a.recvEl.textContent !== a.recv) a.recvEl.textContent = a.recv;
        if (a.dataEl && a.dataEl.textContent !== (a.parsed?.data ?? "")) a.dataEl.textContent = a.parsed?.data ?? "";
      }
    }
    const chev = node.querySelector(".wire-chev");
    if (chev) chev.textContent = node.open ? "▾" : "▸";
  }

  function wireHeadSig(rec) {
    return rec.attempts.length + ":" + rec.attempts.map((a) => a.path).join(",");
  }

  globalThis.konoWire = { open };
  globalThis.ChatWire = { paint, wireHtml, render };
})();
// ---- end chat wire ----
