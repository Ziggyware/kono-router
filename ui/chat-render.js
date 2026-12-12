// ---- rendering ----
const thread = $("#thread");
const nearBottom = () => preferences.scroll && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 120;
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
    body.className = "body md" + (isLong ? " clamped" : "");
    renderMd(body, rawText, true);
    if (imgs) body.insertAdjacentHTML("afterbegin", imgs);

    el.replaceChildren(head, body);
    if (isLong) {
      const expBtn = document.createElement("button");
      expBtn.className = "btn-expand-msg";
      expBtn.textContent = `Show more (${lines} lines) ▾`;
      expBtn.onclick = () => {
        const clamped = body.classList.toggle("clamped");
        expBtn.textContent = clamped ? `Show more (${lines} lines) ▾` : "Show less ▴";
      };
      el.appendChild(expBtn);
    }
    if (rawText) {
      const copy = document.createElement("button");
      copy.type = "button"; copy.className = "message-copy user-copy";
      copy.setAttribute("data-act", "copy"); copy.setAttribute("aria-label", "Copy message");
      copy.innerHTML = `<svg aria-hidden="true"><use href="#i-copy"/></svg> Copy message`;
      el.appendChild(copy);
    }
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
      const compact = raw.length > 4000 ? raw.slice(0, 4000) + "\n… (truncated)" : raw;
      el.innerHTML = `<div class="body tool-result"><div class="tool-result-head"><span class="dim">${esc(m.name ?? "")} ${esc(m.tool_call_id)}</span>${ok === false ? `<span class="no">failed</span>` : ok === true ? `<span class="ok">ok</span>` : ''}</div><pre class="tool-result-pre">${esc(compact)}</pre></div>`;
    }
  } else {
    el.className = "msg a";
    el.innerHTML = `<div class="meta"></div><details class="rs" hidden><summary></summary><div class="rleg"><i class="rk-plan">plan</i><i class="rk-check">check</i><i class="rk-doubt">doubt</i><i class="rk-done">conclusion</i><i class="rk-q">question</i></div><div class="rb"></div></details><div class="md"></div><div class="tcalls"></div><div class="foot"></div>`;
    paint(el, m, i);
  }
  appendMessageTime(el, m);
  return el;
}
function paint(el, m, i) {
  const k = m._m ?? {};
  const live = Boolean(k.live);
  const meta = [];
  if (k.degraded) meta.push(`<span class="warn">all endpoints failed · status only · not added to chat history</span>`);
  else if (live && k.activity) meta.push(`<span class="live chat-activity">${esc(chatActivityText(k.activity, performance.now()))}</span>`);
  else if (live) meta.push(`<span class="live">working</span>`);
  if (live && k.trace) meta.push(`<button data-act="trace" data-tr="${esc(k.trace)}" title="View trace (requires admin access)">trace</button>`);
  if (k.tuple) meta.push(`<b title="${esc(k.provider ?? "")}">${esc(k.tuple)}</b>`);
  $(".meta", el).innerHTML = meta.join("");
  let communications = el.querySelector('.chat-communications');
  if (preferences.communicationLog && k.communications?.length) {
    if (!communications) {
      communications = document.createElement('details');
      communications.className = 'chat-communications';
      communications.addEventListener('toggle', () => { communications.dataset.touched = '1'; });
      $('.meta', el).after(communications);
    }
    const events = k.communications;
    const last = events[events.length - 1];
    // Expandable system-activity timeline: open while live (unless the
    // user folded it), folded once done so completed answers stay clean.
    communications.open = communications.dataset.touched ? communications.open : live;
    communications.innerHTML = `<summary>System activity · ${events.length} phase${events.length === 1 ? '' : 's'} · ${esc(last.label)} <time>${esc(String(last.seconds))}s</time></summary><ol>${events.map(event => `<li><time>${esc(String(event.seconds))}s</time> ${esc(event.label)}</li>`).join('')}</ol>`;
  } else communications?.remove();
  const rs = $("details.rs", el);
  if (m.reasoning_content) {
    rs.hidden = false;
    // Open while thinking, folded once the answer streams; a manual toggle owns it for the rest of the turn.
    if (live && !k.rsTouched) rsSet(rs, k, !m.content);
    const rb = $(".rb", rs), stick = rb.scrollHeight - rb.scrollTop - rb.clientHeight < 40;
    const r = rsRender(rb, m.reasoning_content, !live);
    const thinking = live && !m.content;
    $("summary", rs).innerHTML = `<span class="rhd">${thinking ? "thinking" : "reasoning"} · ${kfmt(m.reasoning_content.length)} chars${k.rsMs ? ` · ${ms(k.rsMs)}` : ""}</span>${rsStrip(r.mix)}${thinking && !rs.open && r.last ? `<span class="rtail">${esc(r.last)}</span>` : ""}`;
    if (stick) rb.scrollTop = rb.scrollHeight;
  }
  const showNotice = Boolean(k.degraded && k.degradedNote && !textOf(m.content).trim());
  if (showNotice) {
    // Router status notices are rendered as escaped diagnostics, never markdown/HTML answers.
    $(".md", el).innerHTML = `<div class="degraded-note">${esc(k.degradedNote)}</div>`;
  } else {
    renderMd($(".md", el), textOf(m.content), !live);
  }
  const tc = $(".tcalls", el);
  const tools = toolSectionHtml(m, i);
  tc.innerHTML = tools;
  tc.hidden = !tools;
  const foot = [];
  if (k.timeoutHelp) foot.push(`<span class="warn">${esc(k.timeoutHelp)}</span>`);
  if (k.error) foot.push(`<span class="err">${esc(k.error)}</span>`);
  if (!live) {
    if (k.ttft) foot.push(`ttft ${ms(k.ttft)}`);
    if (k.total) foot.push(`total ${ms(k.total)}`);
    const gen = (k.total ?? 0) - (k.ttft ?? 0);
    if (k.chars && gen > 0) foot.push(`${f(k.chars / 4 / (gen / 1000), 0)} tok/s`);
    if (k.rounds) foot.push(`${esc(k.rounds)} tool round${Number(k.rounds) > 1 ? "s" : ""}${k.executed?.length ? ` · ${esc(k.executed.map((t) => t.tool).join(", "))}` : ""}`);
    if (k.finish) foot.push(esc(k.finish));
    if (k.trace) foot.push(`<button data-act="trace" data-tr="${esc(k.trace)}">trace</button>`);
    if (k.trace && m.content) {
      foot.push(`<button data-act="fb-up" data-on="${k.feedback === "thumbs_up" ? 1 : 0}" title="good answer — teach the router">👍</button>`);
      foot.push(`<button data-act="fb-down" data-on="${k.feedback === "thumbs_down" ? 1 : 0}" title="bad answer — teach the router">👎</button>`);
    }
    if (i === conv.messages.length - 1 || (k.degraded && !textOf(m.content) && i >= conv.messages.length)) foot.push(`<button data-act="retry">retry</button>`);
    if (textOf(m.content)) foot.push(`<button class="message-copy" data-act="copy" aria-label="Copy message"><svg aria-hidden="true"><use href="#i-copy"/></svg> Copy message</button>`);
  }
  $(".foot", el).innerHTML = foot.join(" · ");
}
function renderThread() {
  // Answered tool results are painted inside their assistant turn, not as cards of their own.
  const nested = nestedToolIndices();
  thread.replaceChildren(...conv.messages.flatMap((m, i) => (nested.has(i) ? [] : [msgEl(m, i)])));
  thread.scrollTop = thread.scrollHeight;
}
thread.addEventListener("toggle", (e) => {
  const el = e.target.closest?.("article"); if (!el) return;
  const m = conv.messages[el.dataset.i];
  // Auto open/fold also fires toggle; only a state the code did not ask for is the user's.
  if (e.target.matches("details.rs")) {
    if (m?._m && e.target.open !== m._m.rsWant) m._m.rsTouched = true;
    return;
  }
  // Tool disclosures remember what the reader opened so repaints do not collapse them.
  if (!m) return;
  const box = m._m ??= {};
  if (e.target.matches("details.tc-group")) box.tcOpen = e.target.open;
  else if (e.target.matches("details.tc")) (box.tcRows ??= {})[e.target.dataset.tc] = e.target.open;
}, true);
function rsSet(rs, k, open) { if (rs.open !== open) { k.rsWant = open; rs.open = open; } }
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
  if (!rb._st || text.length < rb._st.n || !text.startsWith(rb._st.head)) {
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
thread.onclick = async (e) => {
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
  else if (b.dataset.act === "fb-up" || b.dataset.act === "fb-down") {
    // Explicit delayed reward: joins to the routing decision by trace id and
    // updates the (tuple, task class) posterior server-side.
    const signal = b.dataset.act === "fb-up" ? "thumbs_up" : "thumbs_down";
    const tr = m._m?.trace;
    if (!tr) return;
    m._m.feedback = signal; saveConv(); paint(el, m, i);
    if ($("#plearning") && !$("#plearning").checked) { toast("feedback saved locally (learning disabled in settings)"); return; }
    req("/v1/feedback", { method: "POST", body: { trace_id: tr, signal } })
      .then((r) => toast(r.applied ? "feedback recorded — the router learned from it" : `feedback not applied (${r.reason ?? "rejected"})`))
      .catch((err) => toast(`feedback failed: ${err.message}`, true));
  }
  else if (b.dataset.act === "retry") {
    if (chatCtl) return;
    // Retrying an answer is an implicit negative for the decision behind it.
    const lastA = [...conv.messages].reverse().find((x) => x.role === "assistant" && x._m?.trace);
    if (lastA && (!$("#plearning") || $("#plearning").checked)) req("/v1/feedback", { method: "POST", body: { trace_id: lastA._m.trace, signal: "regenerate" } }).catch(() => {});
    while (conv.messages.length && conv.messages.at(-1).role !== "user" && conv.messages.at(-1).role !== "tool") conv.messages.pop();
    saveConv(); renderThread(); complete();
  } else if (b.dataset.act === "results") {
    for (const ta of $$("textarea[data-id]", el)) conv.messages.push({ role: "tool", tool_call_id: ta.dataset.id, name: ta.dataset.name, content: ta.value || "(empty)" });
    saveConv(); renderThread(); complete();
  }
};

