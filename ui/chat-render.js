// ---- rendering ----
const thread = $("#thread");
// Autoscroll follows content ONLY when the reader was already at the
// bottom before the content/viewport resized. If they have scrolled
// up to read, streamed paints, image/font layout, and resizes must
// never yank the view to the bottom. Explicit actions (send, jump to
// latest, new/loaded chat) force the pin; the Follow preference is
// the opt-out for following. Pinning itself is instant (no
// scroll-behavior:smooth chase) and re-applied after late layout —
// images, fonts, details/timeline growth change scrollHeight after
// the synchronous pin.
const threadBottomGap = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight;
const nearBottom = () => preferences.scroll && threadBottomGap() < 120;
let threadAtBottom = threadBottomGap() <= 2, threadPinFrame = 0, threadPinTop = thread.scrollTop;
// "Was at bottom before the resize": after content grows the gap is
// no longer ~0, so the tracked state decides — corroborated by the
// scroll position still sitting at the last bottom position, so a
// stale flag (e.g. a conversation restore that set scrollTop before
// its scroll event fired) cannot yank a reader who is not there.
function threadWasAtBottom() {
  return threadBottomGap() <= 2 || (threadAtBottom && thread.scrollTop >= threadPinTop - 2);
}
function syncThreadBottomState() {
  threadAtBottom = threadBottomGap() <= 2;
  if (threadAtBottom) threadPinTop = thread.scrollTop;
  return threadAtBottom;
}
function applyThreadPin() {
  const max = Math.max(0, Math.ceil(thread.scrollHeight - thread.clientHeight));
  threadPinTop = max;
  if (Math.abs(thread.scrollTop - max) > 0.5) thread.scrollTop = max;
  threadAtBottom = true;
}
function pinThreadToBottom(force = false, wasAtBottom = null) {
  if (!force && (!preferences.scroll || !(wasAtBottom ?? threadWasAtBottom()))) return;
  applyThreadPin();
  // Re-pin across the next two frames: layout that lands after paint
  // (highlighting, collapsed panels opening, sticky tasks) grows the
  // thread after the synchronous pin and would reopen the offset.
  // Each frame re-checks the reader has not scrolled up meanwhile.
  if (threadPinFrame) cancelAnimationFrame(threadPinFrame);
  const repin = () => {
    if (thread.scrollTop < threadPinTop - 2) { threadPinFrame = 0; syncThreadBottomState(); return; }
    applyThreadPin();
  };
  threadPinFrame = requestAnimationFrame(() => {
    threadPinFrame = requestAnimationFrame(() => { threadPinFrame = 0; repin(); });
  });
}
thread.addEventListener("scroll", () => {
  syncThreadBottomState();
  // A deliberate scroll up (or a conversation switch restoring its
  // saved position) cancels the pending re-pin instead of being
  // yanked back down two frames later. Content growth alone fires
  // no scroll event, so it never cancels its own re-pin.
  if (threadPinFrame && thread.scrollTop < threadPinTop - 2) {
    cancelAnimationFrame(threadPinFrame);
    threadPinFrame = 0;
  }
}, { passive: true });
// Late height changes while already at the bottom keep the newest
// event flush: image loads, webfont swap, and viewport/composer
// resizes (clientHeight changes move the bottom edge itself). When
// the reader is not at the bottom, none of these move the view.
thread.addEventListener("load", (e) => {
  if (e.target?.tagName === "IMG") pinThreadToBottom();
}, true);
document.fonts?.ready?.then(() => pinThreadToBottom()).catch(() => {});
if (typeof ResizeObserver === "function") {
  new ResizeObserver(() => { if (preferences.scroll && threadWasAtBottom()) applyThreadPin(); }).observe(thread);
}
// No-change guard: fingerprint the data a chat paint depends on; when
// it is identical to the last paint, skip the DOM update entirely
// (no rebuild, no scroll disturbance, no lost selection/focus).
// Returns null when the data cannot be serialized — callers then
// always update, never skip on a guess.
function chatDataSignature(value) {
  let s;
  try { s = JSON.stringify(value); } catch { return null; }
  if (typeof s !== "string") return null;
  let a = 0x811c9dc5, b = 5381;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = (Math.imul(b, 33) ^ c) >>> 0;
  }
  return `${s.length}:${a.toString(36)}:${b.toString(36)}`;
}
function answeredIds(i) {
  const s = new Set();
  for (let j = i + 1; j < conv.messages.length && conv.messages[j].role === "tool"; j++) s.add(conv.messages[j].tool_call_id);
  return s;
}
function msgEl(m, i) {
  const el = document.createElement("article");
  el.dataset.i = i;
  if (m.role === "user") {
    el.className = "msg u";
    const imgs = Array.isArray(m.content) ? m.content.filter((b) => b.type === "image_url").map((b) => `<img src="${esc(b.image_url.url)}" alt="attachment">`).join("") : "";
    const rawText = textOf(m.content);
    const lines = (rawText.match(/\n/g) || []).length + 1;
    const isLong = lines > 6 || rawText.length > 350;

    const head = document.createElement("div");
    head.className = "u-header";
    head.innerHTML = `<span class="dim" style="font-size:11px">You</span><span class="u-avatar">U</span>`;

    const body = document.createElement("div");
    // A manual expand owns the message: repaints and later sections never
    // re-clamp a message the reader opened.
    const msgExpanded = m._m?.msgExpanded === true;
    body.className = "body md" + (isLong && !msgExpanded ? " clamped" : "");
    renderMd(body, rawText, true);
    if (imgs) body.insertAdjacentHTML("afterbegin", imgs);

    // Text lives in its own rectangle (.u-rect); time, character count
    // and copy sit in a meta row BELOW that rectangle, copy far right.
    // appendMessageTime inserts the time into .u-meta (before the count).
    const rect = document.createElement("div");
    rect.className = "u-rect";
    rect.replaceChildren(head, body);
    if (isLong) {
      // Expand/collapse areas are divs, never <button>: button text does
      // not split across lines, so the area grows widthways instead.
      const expBtn = document.createElement("div");
      expBtn.className = "btn-expand-msg";
      expBtn.setAttribute("role", "button");
      expBtn.tabIndex = 0;
      const paintExp = (clamped) => {
        expBtn.setAttribute("aria-expanded", String(!clamped));
        expBtn.innerHTML = `<span class="tv-tab-word">${clamped ? `Show more (${lines} lines)` : "Show less"}</span><span class="tv-tab-arrow" aria-hidden="true">${clamped ? "▾" : "▴"}</span>`;
      };
      paintExp(!msgExpanded);
      expBtn.onclick = () => {
        const clamped = body.classList.toggle("clamped");
        (m._m ??= {}).msgExpanded = !clamped;
        paintExp(clamped);
      };
      rect.appendChild(expBtn);
    }
    const meta = document.createElement("div");
    meta.className = "u-meta";
    meta.innerHTML = `<span class="char-count">${kfmt(rawText.length)} <span class="char-unit">ch</span></span>`;
    if (rawText) {
      const copy = document.createElement("button");
      copy.type = "button"; copy.className = "message-copy user-copy";
      copy.setAttribute("data-act", "copy"); copy.setAttribute("aria-label", "Copy message");
      copy.innerHTML = `<svg aria-hidden="true"><use href="#i-copy"/></svg>`;
      meta.appendChild(copy);
    }
    el.replaceChildren(rect, meta);
  } else if (m.role === "tool") {
    el.className = "msg t";
    const raw = textOf(m.content);
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    const diff = parsed && typeof parsed === 'object' && typeof parsed.diff === 'string' && parsed.diff.trim() ? parsed.diff : '';
    const path = parsed && typeof parsed === 'object' && typeof parsed.path === 'string' ? parsed.path : (m.name ?? '');
    const ok = parsed && typeof parsed === 'object' ? parsed.ok !== false && !parsed.error : null;
    const summary = parsed && typeof parsed === 'object'
      ? [parsed.changed === true ? 'changed' : parsed.changed === false ? 'no change' : '', parsed.bytes != null ? `${parsed.bytes} bytes` : '', parsed.lines != null ? `${parsed.lines} lines` : '', parsed.message || parsed.error || ''].filter(Boolean).join(' · ')
      : '';
    if (diff) {
      const highlighted = typeof highlightCode === 'function' ? highlightCode(diff, 'diff') : esc(diff);
      el.innerHTML = `<div class="body tool-result"><div class="tool-result-head"><span class="dim">${esc(m.name ?? "tool")}</span>${summary ? `<span class="dim"> · ${esc(summary)}</span>` : ''}<button type="button" class="btn q btn-copy-diff" title="Copy patch">Copy patch</button></div><div class="code-block diff-block tc-diff"><div class="code-bar"><span class="lang"><span class="code-dot"></span>diff · ${esc(path || 'update')}</span></div><pre><code class="language-diff">${highlighted}</code></pre></div></div>`;
    } else {
      // Display never cuts received data: the result renders whole and
      // clamps to 4 lines with an expand edge (storage caps are separate).
      const resExpanded = m._m?.resultExpanded === true;
      el.innerHTML = `<div class="body tool-result"><div class="tool-result-head"><span class="dim">${esc(m.name ?? "")} ${esc(m.tool_call_id)}</span>${ok === false ? `<span class="no">failed</span>` : ok === true ? `<span class="ok">ok</span>` : ''}</div><pre class="tool-result-pre" data-clamp="${resExpanded ? "off" : "on"}">${esc(raw)}</pre><div class="sec-edge" role="button" tabindex="0" aria-label="Expand tool result" title="Expand"></div></div>`;
    }
  } else {
    el.className = "msg a";
    el.innerHTML = `<div class="meta"></div><details class="rs" hidden><summary></summary><div class="rleg"><i class="rk-plan">plan</i><i class="rk-check">check</i><i class="rk-doubt">doubt</i><i class="rk-done">conclusion</i><i class="rk-q">question</i></div><div class="rb"></div><div class="sec-edge" role="button" tabindex="0" aria-label="Expand reasoning" title="Expand"></div></details><div class="md"></div><div class="tcalls"></div><div class="foot"></div>`;
    paint(el, m, i);
  }
  appendMessageTime(el, m);
  return el;
}
function paint(el, m, i) {
  const k = m._m ?? {};
  // Skip the update when nothing this paint depends on changed: the
  // message (incl. _m live/tool/patch/question state), the tool
  // results nested under it, its position, preferences, and — while
  // live — the elapsed-second bucket the activity line displays.
  let paintSig = null;
  if (el && typeof chatDataSignature === "function") {
    const nested = [];
    for (let j = i + 1; j < conv.messages.length && conv.messages[j].role === "tool"; j++) nested.push(conv.messages[j]);
    const sigOf = () => chatDataSignature([i, conv.messages.length, m, nested, preferences, k.live ? Math.floor(performance.now() / 1000) : 0]);
    paintSig = sigOf;
    const sig = sigOf();
    if (sig && el._konoPaintSig === sig) return;
  }
  const live = Boolean(k.live);  const meta = [];
  el.classList.toggle("is-live", live);
  if (k.degraded) meta.push(`<span class="warn">all endpoints failed · status only · not added to chat history</span>`);
  else if (live && k.activity) meta.push(`<span class="live chat-activity" title="${esc(typeof chatActivityDetail === "function" ? chatActivityDetail(k.activity, performance.now()) : "")}">${esc(chatActivityText(k.activity, performance.now()))}</span>`);
  else if (live) meta.push(`<span class="live">working</span>`);
  $(".meta", el).innerHTML = meta.join("");
  // Transcript timeline: keyed row nodes updated in place per paint (see
  // paintTimeline) — never an innerHTML rebuild of the card per chunk, so
  // streaming never loses expanded state, focus, or scroll position.
  paintTimeline(el, m, i);
  if (typeof ChatLiveStrip !== 'undefined') ChatLiveStrip.paint(el, m, k);
  if (typeof StreamRows !== 'undefined') StreamRows.paint(el, m, k);
  if (typeof ChatWire !== 'undefined') ChatWire.paint(el, m, k);
  // Patch apply/reject cards: same keyed discipline, owned by
  // ui/chat-patch-gate.js; a missing module (older bundle) skips silently.
  if (typeof ChatPatchGate !== 'undefined') ChatPatchGate.paintPatchProposals(el, m);
  // Tappable ask_user cards: same keyed discipline, ui/chat-question-gate.js.
  if (typeof ChatQuestionGate !== 'undefined') ChatQuestionGate.paintQuestions(el, m);
  const rs = $("details.rs", el);
  if (m.reasoning_content) {
    rs.hidden = false;
    // Thinking streams into the shared 4-line clamp: the window follows
    // the newest text while live (every chunk visible as it lands), and
    // clamps to the head when the turn ends. A manual toggle owns the
    // section from then on — automatic clamping never touches it.
    if (!k.rsTouched) rsSet(rs, k, false);
    const rb = $(".rb", rs), keepRb = rb.scrollTop;
    const r = rsRender(rb, m.reasoning_content, !live);
    const thinking = live && !m.content;
    // Count number and its "ch" unit are separate spans (unit muted,
    // number not); the duration rides at the END of the summary.
    rs.classList.toggle("rs-live", thinking);
    $("summary", rs).innerHTML = `<span class="rorb" aria-hidden="true"></span><span class="rhd">${thinking ? "thinking" : "reasoning"} · <span class="char-count">${kfmt(m.reasoning_content.length)} <span class="char-unit">ch</span></span></span>${rsStrip(r.mix)}${thinking && rs.dataset.rs !== "expanded" && r.last ? `<span class="rtail">${esc(r.last)}</span>` : ""}${k.rsMs ? `<span class="rs-time">${ms(k.rsMs)}</span>` : ""}`;
    // A clamped live section shows the newest text (the window follows the
    // tail); an expanded section keeps the reader's own place.
    if (thinking && rs.dataset.rs !== "expanded") rb.scrollTop = rb.scrollHeight;
    else rb.scrollTop = keepRb;
  }
  const showNotice = Boolean(k.degraded && k.degradedNote && !textOf(m.content).trim());
  const mdEl = $(".md", el);
  // Display-only simplification (ui/chat-simplify.js): the cached
  // rewrite shows when it matches the current original; m.content
  // itself is never changed.
  const displayText = typeof konoSimplifiedText === "function" ? konoSimplifiedText(m) : textOf(m.content);
  paintTextView(el, m, k, live, displayText);
  if (showNotice) {
    // Router status notices are rendered as escaped diagnostics, never markdown/HTML answers.
    const note = k.errorInfo?.providerAttempts?.length
      ? esc(k.degradedNote).split(/\nProviders tested/)[0] : esc(k.degradedNote);
    mdEl.innerHTML = `<div class="degraded-note">${note}</div>`;
  } else {
    renderMd(mdEl, displayText, !live);
  }
  // While live the clamp window follows the newest text so every chunk is
  // visible the moment it lands; a clamped finished section shows its head.
  if (mdEl.dataset.clamp === "on") mdEl.scrollTop = live ? mdEl.scrollHeight : 0;
  // Hard-fail block: once the turn is over, the structured error rides in
  // the body (with a Retry attached) next to the one-line foot summary.
  const errBlock = live ? "" : errorBlockHtml(k);
  if (errBlock) mdEl.insertAdjacentHTML("beforeend", errBlock);
  const tc = $(".tcalls", el);
  // The timeline is the one tool display. The legacy .tcalls section only
  // renders when the timeline is off/absent, or when a client-owned call
  // is still pending — its answer textarea lives there (Packet A owns
  // wait-for-human in the timeline). Rendering both duplicated every row.
  const rows = toolRowsFor(m, i);
  const timelineShown = Boolean(el.querySelector(".tl-card"));
  const tools = !timelineShown ? toolSectionHtml(m, i)
    : rows.some((r) => r.pending) ? toolSectionHtml(m, i, undefined, { onlyPending: true }) : "";
  tc.innerHTML = tools;
  tc.hidden = !tools;
  const foot = [];
  if (k.timeoutHelp) foot.push(`<span class="warn">${esc(k.timeoutHelp)}</span>`);
  if (k.error) foot.push(`<span class="err">${esc(k.error)}</span>`);
  if (!live) {
    const stats = [];
    if (k.ttft) stats.push(`ttft ${ms(k.ttft)}`);
    if (k.total) stats.push(`total ${ms(k.total)}`);
    const gen = (k.total ?? 0) - (k.ttft ?? 0);
    if (k.chars && gen > 0) stats.push(`${f(k.chars / 4 / (gen / 1000), 0)} tok/s`);
    if (k.rounds) stats.push(`${k.rounds} tool round${Number(k.rounds) > 1 ? "s" : ""}`);
    if (k.usage) stats.push(`${k.usage.estimated ? "~" : ""}${f(k.usage.total_tokens, 0)} tokens${k.usage.estimated ? " (est.)" : ""} · cost unknown`);
    if (k.finish) stats.push(k.finish);
    if (k.tuple) foot.push(`<span class="foot-model">${esc([k.provider, k.tuple, ...stats].filter(Boolean).join(" · "))}</span>`);
    else if (k.provider) foot.push(`<span class="foot-model">${esc([k.provider, ...stats].filter(Boolean).join(" · "))}</span>`);
    else if (stats.length) foot.push(`<span title="${esc(stats.join(" · "))}">details</span>`);
    if (k.localFallback) foot.push(`<span class="foot-local" title="Every provider failed — this answer was generated locally by the ONNX fallback model. Check connection settings, or pick a bigger model in Settings → Local fallback model.">local model</span>`);
    if (k.trace) foot.push(`<button class="trace-btn" data-act="trace" data-tr="${esc(k.trace)}">trace</button>`);
    if (k.trace && m.content) {
      foot.push(`<button data-act="fb-up" data-on="${k.feedback === "thumbs_up" ? 1 : 0}" title="good answer — teach the router">👍</button>`);
      foot.push(`<button data-act="fb-down" data-on="${k.feedback === "thumbs_down" ? 1 : 0}" title="bad answer — teach the router">👎</button>`);
    }
    // Degraded messages already carry Retry in the error block below — don't duplicate it here.
    if (!k.degraded && i === conv.messages.length - 1) foot.push(`<button class="retry-btn" data-act="retry">retry</button>`);
    if (textOf(m.content)) foot.push(`<button class="message-copy" data-act="copy" aria-label="Copy message"><svg aria-hidden="true"><use href="#i-copy"/></svg></button>`);
    // Turn-level copy (user 2026-12-21): the closing assistant message of
    // each user turn carries the aggregate copy patch — every patch since
    // the user's message, labelled with its file/update counts — and a copy
    // of the whole response with thinking left out. Shown once per turn.
    if (i === conv.messages.length - 1 || conv.messages[i + 1]?.role === "user") {
      const turnPatches = turnPatchList(conv.messages, i);
      if (turnPatches.length) {
        const files = new Set(turnPatches.map((p) => p.path)).size;
        foot.push(`<button class="copy-patch-all" data-act="copy-patch-all" title="Copy every patch since your last message">Copy patch · ${files} file${files === 1 ? "" : "s"} · ${turnPatches.length} update${turnPatches.length === 1 ? "" : "s"}</button>`);
      }
      if (turnResponseText(conv.messages, i)) foot.push(`<button class="copy-response" data-act="copy-response" title="Copy the full response, without thinking">Copy response</button>`);
    }
  }
  // No "·" separators between footer buttons (trace/thumbs/retry/copy);
  // the flex gap separates them.
  $(".foot", el).innerHTML = foot.join("");
  // Record the post-paint signature (paint itself settles defaults
  // into _m) so the next identical call is a no-op.
  if (paintSig) el._konoPaintSig = paintSig();
}
// Turn-level copy aggregates (user 2026-12-21): every patch and every
// non-thinking response sentence created since the user's last message.
// Lives after paint() on purpose — the harness slices paint() together
// with the helpers that follow it, so both travel as one unit.
function turnPatchList(messages, upTo) {
  let start = -1;
  for (let j = upTo; j >= 0; j--) if (messages[j] && messages[j].role === "user") { start = j; break; }
  const patches = [];
  for (let j = start + 1; j <= upTo; j++) {
    const m = messages[j];
    if (!m || m.role !== "tool") continue;
    let parsed = null;
    try { parsed = JSON.parse(textOf(m.content)); } catch { /* plain text result — no patch */ }
    if (parsed && typeof parsed === "object" && typeof parsed.diff === "string" && parsed.diff.trim()) {
      patches.push({ path: typeof parsed.path === "string" && parsed.path ? parsed.path : (m.name || "file"), diff: parsed.diff });
    }
  }
  return patches;
}
/** One patch blob: each diff keeps its own file header (synthesized when a
 *  raw hunk arrives without one), so the clipboard text is a valid patch
 *  series in turn order. */
function turnPatchText(patches) {
  return patches.map((p) => (/^--- /m.test(p.diff) ? p.diff : `--- a/${p.path}\n+++ b/${p.path}\n${p.diff}`)).join("\n");
}
/** The response as written — assistant text only. Thinking, tool traffic,
 *  and metadata are not the response and never ride along. */
function turnResponseText(messages, upTo) {
  let start = -1;
  for (let j = upTo; j >= 0; j--) if (messages[j] && messages[j].role === "user") { start = j; break; }
  const parts = [];
  for (let j = start + 1; j <= upTo; j++) {
    const m = messages[j];
    if (m && m.role === "assistant") {
      const t = textOf(m.content).trim();
      if (t) parts.push(t);
    }
  }
  return parts.join("\n\n");
}
// NOTE: paint()'s error-block helpers live here — directly after paint,
// before renderThread — because tests/chat_transcript_timeline_test.ts
// slices paint() out of the bundle by those two markers. Moving them
// above paint() breaks the slice (errorBlockHtml is not defined).
// Plain words for the router's failure kinds; the machine code rides alongside.
const FAILURE_KIND_WORDS = {
  content_policy: "Blocked by an upstream safety filter",
  context_length: "The conversation exceeded the models' context window",
  rate_limit: "Upstream rate limits were hit",
  auth: "An upstream provider rejected its API key",
  credits: "An upstream provider is out of credits or free allowance",
  waf_challenge: "An upstream edge firewall challenged the request",
  timeout: "The upstream request timed out",
  aborted: "The connection was cut before the answer finished",
  bad_request: "The request was rejected as invalid",
  upstream: "The upstream model failed",
};
function failureKindWords(kind) {
  if (!kind) return "";
  return FAILURE_KIND_WORDS[kind] ?? String(kind).replace(/_/g, " ");
}
// Structured hard-fail block, rendered in the message body alongside the
// existing .degraded-note pattern; the one-line foot summary stays as-is.
// Shows what failed, how much was tried, how long it took, what was saved,
// and a Retry attached to the block itself. User stops are not failures:
// they render no block. Fields come from k.errorInfo (Packet C structured
// frame, ui/chat-complete.js) with the live metadata as fallback.
function errorBlockHtml(k) {
  if (!k.error || k.error === "stopped" || (typeof k.error === "string" && k.error.startsWith("Partial response — stopped"))) return "";
  const info = k.errorInfo ?? {};
  const provider = info.provider || k.provider || "";
  const tuple = info.tuple || k.tuple || "";
  const tier = info.tier ?? "";
  const attempts = info.attempts ?? k.attempts ?? null;
  const endpoints = info.endpoints ?? k.endpoints ?? null;
  const kind = info.kind || k.failureKind || "";
  const code = info.code || "";
  const rows = [];
  if (provider || tuple) rows.push(["Failed", esc([provider, tuple].filter(Boolean).join(" · "))]);
  const tried = [tier !== "" && tier !== null ? `tier ${tier}` : "", attempts !== null && attempts !== undefined ? `${attempts} attempt${attempts === 1 ? "" : "s"}` : "", endpoints !== null && endpoints !== undefined ? `across ${endpoints} endpoint${endpoints === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
  if (tried) rows.push(["Tried", esc(tried)]);
  const words = failureKindWords(kind);
  if (words || code) rows.push(["Cause", [words ? esc(words) : "", code ? `<code>${esc(code)}</code>` : ""].filter(Boolean).join(" · ")]);
  if (k.total) rows.push(["Wall time", esc(ms(k.total))]);
  const errText = info.message || (typeof k.error === "string" ? k.error : "");
  if (errText) rows.push(["Error", esc(errText.slice(0, 300))]);
  // All providers fail: list every provider tested with its status and
  // the date/time it was tested (server-stamped tested_at).
  const tested = Array.isArray(info.providerAttempts) ? info.providerAttempts : [];
  if (tested.length) {
    const fmtWhen = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? String(v ?? "") : d.toLocaleString(); };
    rows.push([`Providers tested (${tested.length})`,
      `<ul class="providers-tested">${tested.map((a) => `<li>${esc(a.providerId ?? a.provider ?? "?")}${a.modelId ? `/${esc(a.modelId)}` : ""}: ${esc(a.kind ?? a.state ?? "failed")}${a.status ? ` (HTTP ${esc(a.status)})` : ""} — tested ${esc(fmtWhen(a.tested_at))}</li>`).join("")}</ul>`]);
  }
  rows.push(["Saved", k.degraded ? "Nothing was added to chat history." : k.partial ? "Partial reply kept on screen, excluded from future model context." : "Nothing was saved to chat history."]);
  // No resume-run items in chat (user Dec 15): Retry only.
  return `<div class="degraded-note error-block"><b>Request failed</b>${rows.map(([dt, dd]) => `<div><span class="dim">${esc(dt)}:</span> ${dd}</div>`).join("")}${typeof konoDiagHtml === "function" ? konoDiagHtml(k.errorDiag) : ""}<div><button class="retry-btn" data-act="retry">Retry</button> <span class="dim">re-sends the same prompt</span></div></div>`;
}
let threadRenderSig = null;
function renderThread(bottom = false) {
  // Answered tool results are painted inside their assistant turn, not as cards of their own.
  const nested = nestedToolIndices();
  const visible = conv.messages.length - nested.size;
  // No data change → no chat view update. An explicit bottom request
  // (send, new/loaded chat) still pins; the DOM is left untouched.
  const sigOf = () => chatDataSignature([conv.messages, preferences,
    conv.messages.some((m) => m?._m?.live) ? Math.floor(performance.now() / 1000) : 0]);
  const sig = sigOf();
  if (sig && sig === threadRenderSig && thread.childElementCount === visible) {
    if (bottom) pinThreadToBottom(true);
    return;
  }
  // Capture the reading position BEFORE replacing content resizes
  // the thread: follow to the bottom only if the reader was already
  // there; otherwise keep their place, clamped to the new height.
  const keepTop = thread.scrollTop;
  const wasAtBottom = threadWasAtBottom();
  thread.replaceChildren(...conv.messages.flatMap((m, i) => (nested.has(i) ? [] : [msgEl(m, i)])));
  if (typeof syncTaskPin === "function") syncTaskPin();
  threadRenderSig = sigOf();
  if (bottom) pinThreadToBottom(true);
  else if (wasAtBottom && preferences.scroll) pinThreadToBottom(false, true);
  else {
    thread.scrollTop = Math.min(keepTop, Math.max(0, thread.scrollHeight - thread.clientHeight));
    syncThreadBottomState();
  }
}
thread.addEventListener("toggle", (e) => {
  const el = e.target.closest?.("article"); if (!el) return;
  const m = conv.messages[el.dataset.i];
  // details.rs is clamp-controlled (its open attribute never changes), so
  // a toggle on it is not a user touch — summary/edge clicks own that.
  if (e.target.matches("details.rs")) return;
  // Tool disclosures remember what the reader opened so repaints do not collapse them.
  if (!m) return;
  const box = m._m ??= {};
  if (e.target.matches("details.tc-group")) box.tcOpen = e.target.open;
  else if (e.target.matches("details.tc")) (box.tcRows ??= {})[e.target.dataset.tc] = e.target.open;
}, true);
// The <details> element stays open — a clamped section shows its 4-line
// preview (data-clamp + fade + edge), never display:none. State lives in
// data-rs and the summary's aria-expanded; k.rsWant tracks what code
// asked for so the toggle listener can tell a reader's touch from ours.
function rsSet(rs, k, open) {
  if (k) k.rsWant = open;
  if (rs.open !== true) rs.open = true;
  rs.dataset.rs = open ? "expanded" : "clamped";
  const rb = rs.querySelector(".rb");
  if (rb) rb.dataset.clamp = open ? "off" : "on";
  const s = rs.querySelector("summary");
  if (s) s.setAttribute("aria-expanded", String(open));
}
// Sentence-level cue classes for the reasoning trace. First match wins, so
// corrections outrank conclusions ("but so…" is a doubt, not an answer).
const RK = [
  ["doubt", /^(wait|hmm+|actually|but\b|however|no[,.!]|oops|hold on|on second thought|alternatively|maybe|perhaps|though\b|that'?s (wrong|not))/i],
  ["check", /^(check|verify|test|double[- ]check|confirm|sanity|make sure|let'?s (check|verify|test|confirm))/i],
  ["done", /^(so\b|thus|therefore|hence|answer|final|in (summary|short|conclusion)|overall|that (means|gives)|result|ok(ay)?,? so|done\b)/i],
  ["plan", /^(first|then\b|next|now\b|step|let'?s|let me|i('ll| will| need| should| can| must)|we (need|should|can|must|will)|plan|approach|goal|(\d+[.)]|[-*•])\s)/i],
];
const RK_VAR = { plan: "--blue", check: "--vio", doubt: "--warn", done: "--ok", q: "--fg", "": "--line-2" };
function rkClass(t) { t = t.trim(); for (const [c, re] of RK) if (re.test(t)) return c; return /\?["')\]]*$/.test(t) ? "q" : ""; }
const RS_PIECE = /[^.!?\n]*(?:[.!?]+["')\]]*|\n+|$)\s*/g;
function rsPieces(text, into, mix) {
  for (const p of text.match(RS_PIECE) ?? []) {
    if (!p) continue;
    const c = p.trim() ? rkClass(p) : "";
    mix[c] = (mix[c] ?? 0) + p.length;
    const last = into.lastChild;
    if (last && last.dataset.c === c) { last.textContent += p; continue; }
    const s = document.createElement("span");
    s.dataset.c = c;
    if (c) s.className = "rk-" + c;
    s.textContent = p;
    into.appendChild(s);
  }
}
// Incremental: complete sentences are appended once; only the open tail is
// rebuilt per frame, so a long trace costs O(new text), not O(total).
function rsRender(rb, text, final) {
  // Files/code being thought about display as code blocks while they
  // stream in (unclosed fence included); prose keeps its cue spans.
  // The whole details.rs collapses when the final response arrives
  // (paint: rsSet open only while live, unless the reader toggled it).
  const hasMd = /\*\*[^*]|`[^`\n]|^#{1,6}\s|^[-*•]\s|^\d+[.)]\s/m.test(text);
  if (typeof thinkingHtml === "function" && ((typeof hasCodeFence === "function" && hasCodeFence(text)) || hasMd)) {
    if (rb._st?.richText !== text) {
      const mix = {};
      for (const seg of splitCodeFences(text)) if (seg.type === "text") rsPieces(seg.text, document.createElement("span"), mix);
      rb.innerHTML = thinkingHtml(text);
      rb._st = { n: text.length, mix, head: text.slice(0, 64), tail: document.createElement("span"), richText: text };
    }
    const sentences = text.trim().split(/(?<=[.!?\n])\s+/);
    return { mix: rb._st.mix, last: (sentences.at(-1) ?? "").slice(-140) };
  }
  if (!rb._st || rb._st.richText || text.length < rb._st.n || !text.startsWith(rb._st.head)) {
    rb.replaceChildren();
    rb._st = { n: 0, mix: {}, head: text.slice(0, 64), tail: document.createElement("span") };
  }
  const st = rb._st;
  let cut = text.length;
  if (!final) {
    const re = /[.!?\n]["')\]]*\s+/g; re.lastIndex = st.n; let mm, end = st.n;
    while ((mm = re.exec(text))) end = mm.index + mm[0].length;
    cut = end;
  }
  if (cut > st.n) { st.tail.remove(); rsPieces(text.slice(st.n, cut), rb, st.mix); st.n = cut; }
  const tailMix = {};
  st.tail.replaceChildren();
  rsPieces(text.slice(st.n), st.tail, tailMix);
  if (st.tail.firstChild) rb.appendChild(st.tail);
  const mix = { ...st.mix };
  for (const [c, n] of Object.entries(tailMix)) mix[c] = (mix[c] ?? 0) + n;
  const sentences = text.trim().split(/(?<=[.!?\n])\s+/);
  return { mix, last: (sentences.at(-1) ?? "").slice(-140) };
}
function rsStrip(mix) {
  const total = Object.values(mix).reduce((a, b) => a + b, 0);
  if (!total) return "";
  return `<span class="rstrip" aria-hidden="true">${["plan", "check", "doubt", "done", "q", ""].filter((c) => mix[c]).map((c) => `<i style="flex:${mix[c]};background:var(${RK_VAR[c]})"></i>`).join("")}</span>`;
}
// Expand/collapse areas are div[role=button] (see paint): keyboard
// activation a native <button> would have provided for free.
thread.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const t = e.target.closest?.(".tl-row-btn, .tl-call-btn, .tl-hunk, .tl-panel-btn, .tv-title, .tv-tab, .btn-expand-msg, .sr-summary, .sec-edge");
  if (!t || t.getAttribute("role") !== "button") return;
  e.preventDefault();
  t.click();
});
thread.onclick = async (e) => {
  // Bottom-edge handles expand the section above them and mark the
  // expansion reader-owned (rsTouched / textView / resultExpanded /
  // _tlUser), so automatic clamping and later sections never hide it.
  const edge = e.target.closest?.(".sec-edge");
  if (edge) {
    const art = edge.closest("article");
    const mm = art ? conv.messages[Number(art.dataset.i)] : null;
    const rs = edge.closest("details.rs");
    if (rs && mm) {
      const open = rs.dataset.rs !== "expanded";
      (mm._m ??= {}).rsTouched = true;
      rsSet(rs, mm._m, open);
      return;
    }
    if (edge.classList.contains("tv-tab")) return; // paintTextView's own listener owns the text view
    if (edge.closest(".tl-call, .tl-entry, .tl-toolcalls, .tl-panel") && typeof tlHandleClick === "function") {
      await tlHandleClick(art, mm, edge);
      return;
    }
    const target = edge.previousElementSibling;
    if (target && target.dataset && target.dataset.clamp != null) {
      target.dataset.clamp = "off";
      if (mm) (mm._m ??= {}).resultExpanded = true;
    }
    return;
  }
  // Timeline controls (row/call toggles, hunk expand, panel copy) update
  // their node in place and never trigger a repaint.
  const tlTarget = e.target.closest?.(".tl-row-btn, .tl-call-btn, .tl-hunk, .tl-panel-copy, .tl-panel-btn");
  if (tlTarget) {
    const art = tlTarget.closest("article");
    const mm = art ? conv.messages[Number(art.dataset.i)] : null;
    if (art && mm) { await tlHandleClick(art, mm, tlTarget); return; }
  }
  const diffBtn = e.target.closest('.btn-copy-diff');
  if (diffBtn && !diffBtn.dataset.act) {
    const block = diffBtn.closest('.code-block, .tc-diff, .tc');
    const code = block?.querySelector('pre code, pre');
    if (code) await copyText(code.textContent ?? '', diffBtn);
    return;
  }
  const b = e.target.closest("[data-act]"); if (!b) return;
  const el = b.closest("article"), i = Number(el.dataset.i), m = conv.messages[i];
  if (b.dataset.act === "trace") openTrace(b.dataset.tr);
  else if (b.dataset.act === "copy") await copyText(textOf(m.content), b);
  else if (b.dataset.act === "copy-patch-all") {
    const patches = turnPatchList(conv.messages, i);
    if (patches.length) await copyText(turnPatchText(patches), b);
  }
  else if (b.dataset.act === "copy-response") {
    const response = turnResponseText(conv.messages, i);
    if (response) await copyText(response, b);
  }
  else if (b.dataset.act === "fb-up" || b.dataset.act === "fb-down") {
    // Explicit delayed reward: joins to the routing decision by trace id and
    // updates the (tuple, task class) posterior server-side.
    const signal = b.dataset.act === "fb-up" ? "thumbs_up" : "thumbs_down";
    const tr = m._m?.trace;
    if (!tr) return;
    m._m.feedback = signal; saveConv(); paint(el, m, i);
    if (typeof learningEnabled === "function" ? !learningEnabled() : false) { toast("feedback saved locally (learning disabled in settings)"); return; }
    req("/v1/feedback", { method: "POST", body: { trace_id: tr, signal } })
      .then((r) => toast(r.applied ? "feedback recorded — the router learned from it" : `feedback not applied (${r.reason ?? "rejected"})`))
      .catch((err) => toast(`feedback failed: ${err.message}`, true));
  }
  else if (b.dataset.act === "retry") {
    if (chatCtl) return;
    // Retrying an answer is an implicit negative for the decision behind it.
    const lastA = [...conv.messages].reverse().find((x) => x.role === "assistant" && x._m?.trace);
    if (lastA && (typeof learningEnabled === "function" ? learningEnabled() : true)) req("/v1/feedback", { method: "POST", body: { trace_id: lastA._m.trace, signal: "regenerate" } }).catch(() => {});
    while (conv.messages.length && conv.messages.at(-1).role !== "user" && conv.messages.at(-1).role !== "tool") conv.messages.pop();
    saveConv(); renderThread(); complete();
  } else if (b.dataset.act === "results") {
    for (const ta of $$("textarea[data-id]", el)) conv.messages.push({ role: "tool", tool_call_id: ta.dataset.id, name: ta.dataset.name, content: ta.value || "(empty)" });
    saveConv(); renderThread(); complete();
  }
};



// Receiving-text view (user Dec 14 05:24 CST, revised Dec 19): while text
// streams, a 4-line clamped view pinned to the live tail shows every chunk
// as it arrives; at completion the clamp shows the head with a fade and the
// bottom-edge handle. Manual expansion (title or edge) is reader-owned:
// automatic clamping never touches it, and the next section being created
// never hides it.
function paintTextView(el, m, k, live, displayText) {
  const text = displayText ?? textOf(m.content);
  let wrap = el.querySelector(":scope > .text-view");
  if (!text.trim()) { if (wrap) wrap.hidden = true; return; }
  const mdEl = $(".md", el);
  if (wrap && !wrap.querySelector(".tv-title")) { wrap.remove(); el.querySelector(":scope > .tv-tab")?.remove(); wrap = null; }
  if (!wrap) {
    wrap = document.createElement("div");
    wrap.className = "text-view";
    wrap.innerHTML = `<div role="button" tabindex="0" class="tv-title" aria-expanded="false"></div><div role="button" tabindex="0" class="tv-tab sec-edge" aria-label="Expand text" title="Expand"></div>`;
    const titleBtn = wrap.querySelector(".tv-title");
    const tabBtn = wrap.querySelector(".tv-tab");
    mdEl.before(wrap);
    mdEl.after(tabBtn); // bottom-edge handle under the text (leaves wrap)
    titleBtn.addEventListener("click", () => {
      k.textView = k.textView === "expanded" ? "collapsed" : "expanded";
      paint(el, m, conv.messages.indexOf(m));
    });
    tabBtn.addEventListener("click", () => {
      // The edge expands; a second click clamps again — both states are
      // manual, survive repaints, and later sections never hide them.
      k.textView = k.textView === "expanded" ? "collapsed" : "expanded";
      paint(el, m, conv.messages.indexOf(m));
    });
  }
  wrap.hidden = false;
  // auto: 4-line live tail while streaming, 4-line head when complete.
  // "expanded" and "collapsed" are reader-owned and never auto-changed.
  const state = k.textView ?? "auto";
  const mode = state === "expanded" ? "expanded"
    : state === "collapsed" ? "clamped"
    : live ? "live" : "clamped";
  el.dataset.textView = mode;
  mdEl.dataset.clamp = mode === "expanded" ? "off" : "on";
  const title = el.querySelector(":scope > .text-view .tv-title") ?? wrap.querySelector(".tv-title");
  const firstLine = text.trim().split("\n")[0].slice(0, 120);
  if (title) {
    title.innerHTML = `${mode === "expanded" ? "▾" : "▸"} ${esc(firstLine)}<span class="tv-count">(${text.length})</span>`;
    title.setAttribute("aria-expanded", String(mode === "expanded"));
  }
  const tab = el.querySelector(":scope > .tv-tab");
  if (tab) {
    tab.textContent = "";
    tab.setAttribute("aria-label", mode === "expanded" ? "Collapse text" : "Expand text");
    tab.title = mode === "expanded" ? "Collapse" : "Expand";
  }
}
