// ---- rendering ----
const thread = $("#thread");
const nearBottom = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight < 120;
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
    el.innerHTML = `<div class="body"><span class="dim">${esc(m.name ?? "")} ${esc(m.tool_call_id)} →</span> ${esc(textOf(m.content))}</div>`;
  } else {
    el.className = "msg a";
    el.innerHTML = `<div class="meta"></div><details class="rs" hidden><summary></summary><div class="rleg"><i class="rk-plan">plan</i><i class="rk-check">check</i><i class="rk-doubt">doubt</i><i class="rk-done">conclusion</i><i class="rk-q">question</i></div><div class="rb"></div></details><div class="md"></div><div class="tcalls"></div><div class="foot"></div>`;
    paint(el, m, i);
  }
  return el;
}
function paint(el, m, i) {
  const k = m._m ?? {};
  const live = Boolean(k.live);
  const meta = [];
  if (k.degraded) meta.push(`<span class="warn">all endpoints failed · status only · not added to chat history</span>`);
  else if (live && !k.ttft) meta.push(`<span class="live">${k.routing ? `routing · ${k.routing} attempts` : "routing"}</span>`);
  else if (live && k.toolRun) meta.push(`<span class="live">tool round ${esc(k.rounds)} · ${esc(k.toolRun)}</span>`);
  else if (live) meta.push(`<span class="live">streaming</span>`);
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
      try { args = JSON.stringify(JSON.parse(args), null, 2); } catch { /* partial JSON while streaming */ }
      return `<div class="tc"><div class="h"><b>${esc(t.function?.name ?? "")}</b><span class="dim">${esc(t.id ?? "")}</span></div><pre>${esc(args)}</pre>${open ? `<textarea data-id="${esc(t.id)}" data-name="${esc(t.function?.name ?? "")}" aria-label="Result for ${esc(t.function?.name ?? "")}" placeholder="result"></textarea>` : ""}</div>`;
    }).join("") + (open ? `<div class="row"><button class="btn" data-act="results">send ${m.tool_calls.length} result${m.tool_calls.length > 1 ? "s" : ""}</button></div>` : "");
  } else tc.innerHTML = "";
  const executed = (k.executed ?? []).map((t) => {
    let args = t.arguments ?? "";
    try { args = JSON.stringify(JSON.parse(args), null, 2); } catch { /* preserve raw arguments */ }
    return `<div class="tc"><div class="h"><b>${esc(t.tool ?? t.name ?? "tool")}</b><span class="dim">${t.round ? `round ${esc(t.round)} · ` : ""}${t.status ?? (t.ok ? "completed" : "failed")}${Number.isFinite(t.ms) ? ` · ${ms(t.ms)}` : ""}</span></div><pre>${esc(args || "Arguments unavailable")}</pre>${t.error ? `<div class="dim" style="padding:0 12px 8px">${esc(t.error)}</div>` : ""}</div>`;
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
    req("/v1/feedback", { method: "POST", body: { trace_id: tr, signal } })
      .then((r) => toast(r.applied ? "feedback recorded — the router learned from it" : `feedback not applied (${r.reason ?? "rejected"})`))
      .catch((err) => toast(`feedback failed: ${err.message}`, true));
  }
  else if (b.dataset.act === "retry") {
    if (chatCtl) return;
    // Retrying an answer is an implicit negative for the decision behind it.
    const lastA = [...conv.messages].reverse().find((x) => x.role === "assistant" && x._m?.trace);
    if (lastA) req("/v1/feedback", { method: "POST", body: { trace_id: lastA._m.trace, signal: "regenerate" } }).catch(() => {});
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

  const architectTemperature = optionalSamplingNumber("p-architect-temperature", "Architect temperature", 0, 2);
  const architectRounds = optionalSamplingNumber("p-architect-rounds", "Architect rounds", 1, 32, true);
  const architectTokens = optionalSamplingNumber("p-architect-max-tokens", "Architect max tokens", 1, 32768, true);
  const builderTokens = optionalSamplingNumber("p-builder-max-tokens", "Builder max tokens", 1, 32768, true);
  return {
    sampling,
    kono_continue: $("#pcontinue").checked,
    kono_continue_rounds: continuations,
    rounds,
    architectTemperature: architectTemperature ?? KONO_CONFIG.generation.architectTemperature,
    architectRounds: architectRounds ?? KONO_CONFIG.generation.architectMaxRounds,
    architectTokens,
    builderTokens: builderTokens ?? KONO_CONFIG.generation.builderMaxTokens,
  };
}

