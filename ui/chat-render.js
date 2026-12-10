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
function _toolArgsObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}
function _unifiedDiffFromEdit(oldText, newText, path) {
  const a = String(oldText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');
  // Small LCS diff for readable preview; fall back to a simple replace hunk.
  const max = 4000;
  const A = a.length > max ? a.slice(0, max) : a;
  const B = b.length > max ? b.slice(0, max) : b;
  const n = A.length, m = B.length;
  let rows;
  if (n * m <= 250000) {
    const dp = Array(n + 1);
    for (let i = 0; i <= n; i++) { dp[i] = new Uint16Array(m + 1); }
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    rows = [];
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) { rows.push({ t: ' ', s: A[i] }); i++; j++; }
      else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) { rows.push({ t: '+', s: B[j++] }); }
      else { rows.push({ t: '-', s: A[i++] }); }
    }
  } else {
    rows = [];
    for (const s of A) rows.push({ t: '-', s });
    for (const s of B) rows.push({ t: '+', s });
  }
  // Trim long unchanged context, keep 3 lines around changes.
  const keep = new Array(rows.length).fill(false);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].t === ' ') continue;
    for (let k = Math.max(0, i - 3); k <= Math.min(rows.length - 1, i + 3); k++) keep[k] = true;
  }
  const out = [];
  const p = String(path || 'file');
  out.push(`--- a/${p}`);
  out.push(`+++ b/${p}`);
  let i = 0;
  while (i < rows.length) {
    while (i < rows.length && !keep[i]) i++;
    if (i >= rows.length) break;
    let j = i;
    while (j < rows.length && keep[j]) j++;
    // Count old/new lines in hunk.
    let oldN = 0, newN = 0;
    for (let k = i; k < j; k++) { if (rows[k].t !== '+') oldN++; if (rows[k].t !== '-') newN++; }
    out.push(`@@ -${1} +${1} @@`);
    if (i > 0) out.push(' @@ ...');
    for (let k = i; k < j; k++) out.push(rows[k].t + rows[k].s);
    if (j < rows.length) out.push(' @@ ...');
    i = j;
  }
  if (a.length > max || b.length > max) out.push('... diff preview truncated (file too large for live preview)');
  return out.join('\n');
}
function toolDiffPreview(name, argsRaw) {
  const args = _toolArgsObj(argsRaw);
  if (!args) return '';
  const n = String(name || '');
  // Unified diff patch passed directly.
  if ((n === 'fs_patch' || n === 'patch' || n === 'apply_patch' || n === 'edit_file' || n === 'modify_file') && typeof args.patch === 'string' && args.patch.trim()) {
    const p = String(args.path || 'file');
    const patch = args.patch.includes('diff --git') || args.patch.startsWith('--- ') ? args.patch : `--- a/${p}\n+++ b/${p}\n${args.patch}`;
    return { kind: 'diff', path: p, diff: patch };
  }
  // Structured edits.
  if ((n === 'fs_patch' || n === 'patch' || n === 'edit_file' || n === 'apply_patch' || n === 'modify_file') && Array.isArray(args.edits) && args.edits.length) {
    const p = String(args.path || 'file');
    const parts = [];
    for (const e of args.edits.slice(0, 8)) {
      if (e && typeof e === 'object' && ('old' in e || 'new' in e) && ('start_line' in e === false)) {
        parts.push(_unifiedDiffFromEdit(String(e.old ?? ''), String(e.new ?? ''), p));
      } else if (e && typeof e === 'object' && ('start_line' in e || 'end_line' in e)) {
        parts.push(`--- a/${p}\n+++ b/${p}\n@@ -${e.start_line ?? '?'} +${e.start_line ?? '?'} @@\n+${String(e.new ?? '').split('\n').join('\n+')}`);
      } else {
        parts.push(`--- a/${p}\n+++ b/${p}\n@@\n+ ${esc(String(typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 200))}`);
      }
    }
    return { kind: 'diff', path: p, diff: parts.join('\n') };
  }
  // File write/create: show as an all-addition patch preview.
  if ((n === 'fs_write' || n === 'write_file' || n === 'save_file' || n === 'create_file') && typeof args.content === 'string') {
    const p = String(args.path || 'file');
    const mode = String(args.mode || 'write');
    const lines = args.content.replace(/\r\n/g, '\n').split('\n');
    const cap = 120;
    const body = lines.slice(0, cap).map((l) => `+${l}`).join('\n');
    const more = lines.length > cap ? `\n+... (${lines.length - cap} more lines)` : '';
    return { kind: 'diff', path: p, diff: `--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${lines.length} @@ ${mode === 'append' ? '(append)' : '(write)'}\n${body}${more}` };
  }
  // Full-file rewrite via generic edit tools.
  if ((n === 'edit_file' || n === 'modify_file') && typeof args.new_text === 'string' && typeof args.old_text === 'string') {
    const p = String(args.path || 'file');
    return { kind: 'diff', path: p, diff: _unifiedDiffFromEdit(args.old_text, args.new_text, p) };
  }
  return '';
}
function renderToolDiffHtml(name, argsRaw) {
  const info = toolDiffPreview(name, argsRaw);
  if (!info || !info.diff) return '';
  // Reuse highlightCode for diff rendering.
  const highlighted = typeof highlightCode === 'function' ? highlightCode(info.diff, 'diff') : esc(info.diff);
  return `<div class="tc-diff code-block diff-block"><div class="code-bar"><span class="lang"><span class="code-dot"></span>diff · ${esc(info.path)}</span><div class="actions"><button class="btn q btn-copy-diff" title="Copy as patch/diff">Copy patch</button></div></div><pre><code class="language-diff">${highlighted}</code></pre></div>`;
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
  if (m.tool_calls?.length) {
    const done = answeredIds(i);
    const open = !live && i === conv.messages.length - 1 && m.tool_calls.some((t) => !done.has(t.id));
    tc.innerHTML = m.tool_calls.map((t) => {
      let args = t.function?.arguments ?? "";
      let parsed = null;
      try { parsed = JSON.parse(args); args = JSON.stringify(parsed, null, 2); } catch { /* partial JSON while streaming */ }
      const diff = renderToolDiffHtml(t.function?.name ?? "", parsed ?? t.function?.arguments ?? "");
      const raw = `<details class="tc-raw"${diff ? "" : " open"}><summary>${diff ? "raw args" : "arguments"}</summary><pre>${esc(args)}</pre></details>`;
      return `<div class="tc">${diff ? `<div class="tc-live-kind">${esc(diff ? "file update (diff preview)" : "")}</div>` : ""}<div class="h"><b>${esc(t.function?.name ?? "")}</b><span class="dim">${esc(t.id ?? "")}</span></div>${diff}${raw}${open ? `<textarea data-id="${esc(t.id)}" data-name="${esc(t.function?.name ?? "")}" aria-label="Result for ${esc(t.function?.name ?? "")}" placeholder="result"></textarea>` : ""}</div>`;
    }).join("") + (open ? `<div class="row"><button class="btn" data-act="results">send ${m.tool_calls.length} result${m.tool_calls.length > 1 ? "s" : ""}</button></div>` : "");
  } else tc.innerHTML = "";
  const executed = (k.executed ?? []).map((t) => {
    let args = t.arguments ?? "";
    let parsed = null;
    try { parsed = JSON.parse(args); args = JSON.stringify(parsed, null, 2); } catch { /* preserve raw arguments */ }
    const name = t.tool ?? t.name ?? "tool";
    const diff = renderToolDiffHtml(name, parsed ?? t.arguments ?? "");
    const raw = `<details class="tc-raw"${diff ? "" : " open"}><summary>${diff ? "raw args" : "arguments"}</summary><pre>${esc(args || "Arguments unavailable")}</pre></details>`;
    return `<div class="tc"><div class="h"><b>${esc(name)}</b><span class="dim">${t.round ? `round ${esc(t.round)} · ` : ""}${t.status ?? (t.ok ? "completed" : "failed")}${Number.isFinite(t.ms) ? ` · ${ms(t.ms)}` : ""}</span></div>${diff}${raw}${t.error ? `<div class="dim" style="padding:0 12px 8px">${esc(t.error)}</div>` : ""}</div>`;
  }).join("");
  if (executed) tc.insertAdjacentHTML("beforeend", executed);
  const foot = [];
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
  thread.replaceChildren(...conv.messages.map(msgEl));
  thread.scrollTop = thread.scrollHeight;
}
thread.addEventListener("toggle", (e) => {
  const el = e.target.closest?.("article"); if (!el || !e.target.matches("details.rs")) return;
  const m = conv.messages[el.dataset.i];
  // Auto open/fold also fires toggle; only a state the code did not ask for is the user's.
  if (m?._m && e.target.open !== m._m.rsWant) m._m.rsTouched = true;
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

// Validate before adding an assistant turn or dispatching a request.
function optionalSamplingNumber(id, label, min, max, integer = false) {
  const raw = $("#" + id).value.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${label} must be ${integer ? "a whole number" : "a number"} from ${min} to ${max}`);
  }
  return value;
}
function generationSettings() {
  const rounds = Number($("#ptool-rounds").value);
  const continuations = Number($("#pcontinue-rounds").value);
  const budgetCap = Number($("#pbudget-cap").value);
  if (!$("#ptool-rounds").value.trim() || !Number.isInteger(rounds) || rounds < 0 || rounds > 32) throw new Error("Tool rounds must be a whole number from 0 to 32");
  if (!$("#pcontinue-rounds").value.trim() || !Number.isInteger(continuations) || continuations < 0 || continuations > 6) throw new Error("Continuation rounds must be a whole number from 0 to 6");
  if (!Number.isInteger(budgetCap) || budgetCap < 128 || budgetCap > 32768) throw new Error("Automatic output cap must be a whole number from 128 to 32768");

  const sampling = {};
  const numeric = [
    ["ptop-p", "Top-p", 0, 1, false, "top_p"],
    ["pfrequency-penalty", "Frequency penalty", -2, 2, false, "frequency_penalty"],
    ["ppresence-penalty", "Presence penalty", -2, 2, false, "presence_penalty"],
    ["prepetition-penalty", "Repetition penalty", 0, 2, false, "repetition_penalty"],
    ["ptop-k", "Top-k", 1, 500, true, "top_k"],
    ["ptop-a", "Top-a", 0, 1, false, "top_a"],
    ["pmin-p", "Min-p", 0, 1, false, "min_p"],
    ["pseed", "Seed", 0, 2147483647, true, "seed"],
  ];
  for (const [id, label, min, max, integer, field] of numeric) {
    const value = optionalSamplingNumber(id, label, min, max, integer);
    if (value !== undefined) sampling[field] = value;
  }
  const stop = $("#pstop").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (stop.length > 4) throw new Error("Use at most four stop sequences");
  if (stop.some((s) => s.length > 256)) throw new Error("Each stop sequence must be at most 256 characters");
  if (stop.length) sampling.stop = stop;

  const format = $("#pformat").value;
  if (format === "json_object") sampling.response_format = { type: "json_object" };
  const parallel = $("#pparallel-tools").value;
  if (parallel === "true" || parallel === "false") sampling.parallel_tool_calls = parallel === "true";
  const toolChoice = $("#ptool-choice").value;
  if ((toolChoice === "auto" || toolChoice === "required") && !$("#pauto").checked) {
    throw new Error("Enable Router tools before choosing auto or required tool calls");
  }
  if (["auto", "required", "none"].includes(toolChoice)) sampling.tool_choice = toolChoice;

  const reasoningText = $("#preasoning").value.trim();
  if (reasoningText) {
    let parsed;
    try { parsed = JSON.parse(reasoningText); } catch { throw new Error("Reasoning options must be valid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Reasoning options must be a JSON object");
    if (JSON.stringify(parsed).length > 4096) throw new Error("Reasoning options must be at most 4096 characters");
    sampling.reasoning = parsed;
  }

  const biasText = $("#plogit-bias").value.trim();
  if (biasText) {
    let parsed;
    try { parsed = JSON.parse(biasText); } catch { throw new Error("Logit bias must be valid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Logit bias must be a JSON object of token IDs to numeric values");
    const entries = Object.entries(parsed);
    if (entries.length > 256) throw new Error("Logit bias may contain at most 256 token IDs");
    const logitBias = {};
    for (const [tokenId, raw] of entries) {
      const value = raw;
      if (!/^[0-9]+$/.test(tokenId) || typeof value !== "number" || !Number.isFinite(value) || value < -100 || value > 100) {
        throw new Error("Logit bias keys must be token IDs and values must be numbers from -100 to 100");
      }
      logitBias[tokenId] = value;
    }
    sampling.logit_bias = logitBias;
  }

  const builderTemperature = optionalSamplingNumber("p-builder-temperature", "Builder temperature", 0, 2);
  const builderTokens = optionalSamplingNumber("p-builder-max-tokens", "Builder max tokens", 1, 32768, true);
  const gate = ($("#pgate")?.value || "auto");
  const gateRoundsRaw = Number($("#pgate-rounds")?.value || KONO_CONFIG.chatParams["pgate-rounds"] || 6);
  const gateRounds = Number.isInteger(gateRoundsRaw) ? Math.max(1, Math.min(12, gateRoundsRaw)) : 6;
  return {
    sampling,
    kono_continue: $("#pcontinue").checked,
    kono_continue_rounds: continuations,
    rounds,
    builderTemperature: builderTemperature ?? KONO_CONFIG.generation.builderTemperature,
    builderTokens: builderTokens ?? KONO_CONFIG.generation.builderMaxTokens,
    gate: ["auto", "always", "off"].includes(gate) ? gate : "auto",
    gateRounds,
    runner: $("#prunner") ? $("#prunner").checked : true,
    learning: $("#plearning") ? $("#plearning").checked : true,
    workspaceRag: $("#pworkspace-rag") ? $("#pworkspace-rag").checked : true,
    showDiffs: $("#pshow-diffs") ? $("#pshow-diffs").checked : true,
  };
}

