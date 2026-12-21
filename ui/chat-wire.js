// Chat wire: the raw data sent to and received from the server, displayed
// exactly as it is transmitted. Every chat request opens one attempt entry
// on the message's wire record: the sent pane holds the request body bytes
// as they went out, the received pane grows with every response chunk the
// moment it lands. Each transmission is displayed once — retries and tool
// rounds append new numbered attempts, never re-render an old one. Panes
// scroll so every character is reachable; the section itself is folded by
// default so the compact chat view stays compact.
// Loaded before ui/chat-render.js (paint() calls ChatWire.paint at runtime);
// classic script, exposes konoWire (recorder, used by ui/core.js chatRequest)
// and ChatWire (renderer).
// ---- chat wire (request/response transmission view) ----
(function () {
  const RECV_CAP = 2 * 1024 * 1024;
  const SENT_CAP = 256 * 1024;
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const kbytes = (n) => n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + " MB" : n >= 1024 ? (n / 1024).toFixed(1) + " kB" : n + " B";

  function open(meta) {
    if (!meta || typeof meta !== "object") return makeSink({ attempts: [] });
    if (meta.wire && Array.isArray(meta.wire.attempts)) return makeSink(meta.wire);
    const rec = { attempts: [], done: false };
    meta.wire = rec;
    return makeSink(rec);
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
        cur.recv += cur.decoder.decode(bytes, { stream: true });
        // Incremental append: the pane follows the stream as it is
        // transmitted without re-rendering megabytes per chunk.
        const pre = cur.recvEl;
        if (pre) {
          pre.textContent = cur.recv;
          if (pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48) pre.scrollTop = pre.scrollHeight;
        }
        const cap = cur.recvCapEl;
        if (cap) cap.textContent = kbytes(cur.recv.length) + (cur.live ? "" : "");
        notifyHead(rec);
      },
      done() {
        if (!cur) { rec.done = true; notify(); return; }
        cur.recv += cur.decoder.decode();
        cur.live = false;
        rec.done = true;
        notify();
      },
      fail(message) {
        if (cur) {
          cur.recv += cur.decoder.decode();
          cur.live = false;
          cur.error = String(message ?? "request failed").slice(0, 400);
        }
        rec.done = true;
        notify();
      },
    };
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
    return `<div class="wire-attempt" data-attempt="${i + 1}">` +
      `<div class="wire-cap"><span class="wire-dir">→ sent${n}</span><span>${esc(a.method)} ${esc(a.path)}</span><span class="wire-size">· ${kbytes(a.sent.length)}</span>${a.sentTruncated ? ` <span class="dim">(truncated for display)</span>` : ""}</div>` +
      `<pre class="wire-pre wire-sent">${esc(a.sent)}</pre>` +
      `<div class="wire-cap"><span class="wire-dir">← received${n}</span>${a.status ? `<span>HTTP ${a.status}</span>` : ""}<span class="wire-size wire-recv-size">· ${kbytes(a.recv.length)}</span>${live}${err}</div>` +
      `<pre class="wire-pre wire-recv">${esc(a.recv)}</pre>` +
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
      if (attempts[i].recvEl) attempts[i].recvEl.textContent = attempts[i].recv;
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
