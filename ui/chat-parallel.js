// ---- parallel runs + judge --------------------------------------------------
// One prompt, several models at once. The panel shows every request
// live; when all settle, a judge pass scores the answers. A 100%-
// confident judge adopts its pick into the thread; anything less and
// the candidates come back to the user, presented to fit their kind
// (apps get a sandbox preview, code a code block, prose a readable card).
let parRunning = false;

function parallelModels(n) {
  const base = $("#cmodel")?.value.trim() || KONO_CONFIG.models.auto;
  return [...new Set([base, KONO_CONFIG.models.smart, KONO_CONFIG.models.code, KONO_CONFIG.models.reasoning])].slice(0, n);
}
function parLetter(i) { return String.fromCharCode(65 + i); }

async function parFetch(model, messages, session, rounds = (typeof deriveSettings === "function" ? deriveSettings(readSelectedModes(), overridesFromSelections(readSelectedModes(), currentBehaviorSelections())).rounds : KONO_CONFIG.generation.toolRounds)) {
  const body = { model, messages, stream: false, ...(rounds > 0 && $("#pauto")?.checked ? { tools: "auto", kono_rounds: rounds } : {}) };
  const d = await req("/v1/chat/completions", { method: "POST", body, session });
  if (d.error) throw new Error(cleanErrorText(d.error.message) || "request failed");
  if (d.kono?.degraded === true) throw new Error("all endpoints failed (degraded)");
  const text = d.choices?.[0]?.message?.content ?? "";
  if (hasRawHttpHeaders(String(text))) throw new Error("upstream sent raw HTTP headers");
  if (!String(text).trim()) throw new Error("empty answer");
  return String(text);
}

function renderParJobs(jobs) {
  const box = $("#par-jobs");
  if (!box) return;
  const running = jobs.filter((j) => j.status === "running").length;
  $("#par-status").textContent = running ? `${running} of ${jobs.length} requests running…` : "all requests finished";
  box.innerHTML = jobs.map((j, i) => `<div class="par-job ${j.status}">
    <span class="par-letter">${parLetter(i)}</span>
    <span class="par-model">${esc(j.model)}</span>
    <span class="par-state">${j.status === "running" ? "running · " + Math.round((Date.now() - j.t0) / 1000) + "s" : j.status === "done" ? "done · " + (j.ms / 1000).toFixed(1) + "s" : "failed" + (j.error ? " · " + esc(j.error) : "")}</span>
  </div>`).join("");
}

function parKind(text) {
  if (/```html|<!doctype html|<html[\s>]/i.test(text)) return "html";
  if (/```/.test(text)) return "code";
  return "text";
}
function parHtmlCode(text) {
  const m = text.match(/```html\n([\s\S]*?)```/);
  return m ? m[1] : text.trim();
}

async function runParallel() {
  const cs = activeConvState();
  if (cs.parRunning) { toast("a parallel run is already going in this conversation"); return; }
  const prompt = $("#cinput").value.trim();
  if (!prompt) { toast("type the prompt first, then run it in parallel", true); return; }
  const models = parallelModels(Number(preferences.comparison));
  cs.parRunning = true; parRunning = true;
  const epoch = cs.generation;
  const isLive = () => epoch === cs.generation;
  // The prompt enters the thread once, exactly like a normal send.
  globalThis.wspKit?.onSend?.(prompt, false);
  cs.conv.messages.push({ role: "user", content: prompt });
  $("#cinput").value = ""; autosize($("#cinput"));
  saveConv(cs); renderThread();
  const panel = $("#par-panel");
  panel.hidden = false;
  $("#par-results").innerHTML = "";
  $("#par-title").textContent = `Parallel run — ${models.length} models, one prompt`;
  const jobs = models.map((model) => ({ model, status: "running", t0: Date.now(), ms: 0, content: "", error: "" }));
  renderParJobs(jobs);
  const timer = setInterval(() => { if (isLive() && isActiveConv(cs)) renderParJobs(jobs); }, (globalThis.konoTiming?.('timing_chat_parallel_1') ?? 500));
  const sys = $("#psys").value.trim();
  const messages = [...(sys ? [{ role: "system", content: sys }] : []), ...wireHistory(cs.conv.messages)];
  await Promise.allSettled(jobs.map(async (j) => {
    try { j.content = await parFetch(j.model, messages, cs.session); j.status = "done"; }
    catch (e) { j.status = "error"; j.error = e.message || String(e); }
    j.ms = Date.now() - j.t0;
    if (isLive() && isActiveConv(cs)) renderParJobs(jobs);
  }));
  clearInterval(timer);
  cs.parRunning = false; parRunning = false;
  if (!isLive()) return;
  if (isActiveConv(cs)) renderParJobs(jobs);
  const done = jobs.filter((j) => j.status === "done");
  if (!done.length) {
    $("#par-results").innerHTML = `<div class="par-note">Every request failed — nothing to judge. Check the connection and try again.</div>`;
    return;
  }
  if (done.length === 1) { adoptParAnswer(done[0], jobs, cs, "Only one request finished, so there was nothing to judge."); return; }
  await judgeParAnswers(prompt, jobs, done, epoch, cs);
}

async function judgeParAnswers(prompt, jobs, done, epoch, cs) {
  $("#par-status").textContent = "judging the answers…";
  let verdict = null;
  try {
    const parts = done.map((j) => `--- ANSWER ${parLetter(jobs.indexOf(j))} (model ${j.model}) ---\n${j.content.slice(0, 5000)}`).join("\n\n");
    const judgePrompt = [
      "You are the judge. Several models answered the same user request. Pick the single best answer.",
      "Judge on correctness, completeness, and how directly it satisfies the request. Do not reward length by itself.",
      'Reply with ONLY a JSON object, no other text: {"winner": <answer number, counting only the answers shown, starting at 1>, "confidence": <0 to 1>, "reason": "<one sentence>", "scores": [<one 0-10 score per answer, in the order shown>]}',
      "confidence is how sure you are that the winner is clearly the best. Use 1 only when it is not close.",
      "", "USER REQUEST:", prompt, "", parts,
    ].join("\n");
    const raw = await parFetch(KONO_CONFIG.models.smart, [{ role: "user", content: judgePrompt }], cs.session, 0);
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) verdict = JSON.parse(m[0]);
  } catch { verdict = null; }
  if (epoch !== cs.generation) return;
  const winnerJob = verdict ? done[Number(verdict.winner) - 1] : null;
  const conf = verdict ? Number(verdict.confidence) : NaN;
  if (winnerJob && conf >= 0.999) { adoptParAnswer(winnerJob, jobs, cs, verdict.reason || "The judge was 100% confident.", verdict); return; }
  presentParChoices(jobs, done, verdict, cs);
}

function adoptParAnswer(job, jobs, cs, note, verdict) {
  const doneCount = jobs.filter((j) => j.status === "done").length;
  const foot = verdict
    ? `\n\n*⚖️ Judge's pick — answer ${parLetter(jobs.indexOf(job))} (${job.model}) from ${doneCount} parallel answers, confidence ${Math.round(Number(verdict.confidence) * 100)}%. ${verdict.reason || ""}*`
    : `\n\n*⚖️ ${note}*`;
  cs.conv.messages.push({ role: "assistant", content: job.content + foot });
  saveConv(cs); if (isActiveConv(cs)) renderThread(); else cs.unread = true;
  $("#par-status").textContent = "done — the judge's pick is in the thread";
  $("#par-results").innerHTML = `<div class="par-note">⚖️ <b>Answer ${parLetter(jobs.indexOf(job))}</b> (${esc(job.model)}) was adopted into the thread. ${esc(note)}</div>`;
}

function presentParChoices(jobs, done, verdict, cs) {
  const lean = verdict && done[Number(verdict.winner) - 1] ? `the judge leaned ${parLetter(jobs.indexOf(done[Number(verdict.winner) - 1]))} but was only ${Math.round(Number(verdict.confidence) * 100)}% confident — your call` : "the judge couldn't decide — your call";
  $("#par-status").textContent = lean;
  const box = $("#par-results");
  box.innerHTML = (verdict?.reason ? `<div class="par-note">Judge's note: ${esc(verdict.reason)}</div>` : "") + done.map((j) => {
    const i = jobs.indexOf(j);
    const kind = parKind(j.content);
    const score = verdict?.scores?.[done.indexOf(j)];
    const body = kind === "text"
      ? `<div class="par-text">${esc(j.content.slice(0, 4000))}</div>`
      : `<pre class="par-code">${esc(j.content.slice(0, 6000))}</pre>`;
    return `<div class="par-card">
      <div class="par-card-h"><span class="par-letter">${parLetter(i)}</span><b>${esc(j.model)}</b><span class="dim">${(j.ms / 1000).toFixed(1)}s${score != null ? " · judge score " + esc(String(score)) + "/10" : ""} · ${kind === "html" ? "app" : kind}</span>
      <span style="margin-left:auto;display:flex;gap:6px">${kind === "html" ? `<button class="btn q" data-par-preview="${i}">▶ preview</button>` : ""}<button class="btn" data-par-use="${i}">Use this answer</button></span></div>
      ${body}
    </div>`;
  }).join("");
  box.querySelectorAll("[data-par-use]").forEach((b) => b.addEventListener("click", () => {
    const idx = Number(b.dataset.parUse);
    const job = jobs[idx];
    cs.conv.messages.push({ role: "assistant", content: job.content + `\n\n*⚖️ Your pick from ${done.length} parallel answers (answer ${parLetter(idx)}, ${job.model}).*` });
    saveConv(cs); renderThread();
    $("#par-results").innerHTML = `<div class="par-note">⚖️ Answer ${parLetter(idx)} is in the thread.</div>`;
    $("#par-status").textContent = "done — your pick is in the thread";
  }));
  box.querySelectorAll("[data-par-preview]").forEach((b) => b.addEventListener("click", () => {
    const idx = Number(b.dataset.parPreview);
    launchAppSandbox(parHtmlCode(jobs[idx].content), "Parallel answer " + parLetter(idx));
  }));
}

$("#par-close")?.addEventListener("click", () => { $("#par-panel").hidden = true; });


function updateInputStats(t) {
  const meta = $("#cinput-meta");
  if (!meta) return;
  const val = t.value;
  const lines = val ? (val.match(/\n/g) || []).length + 1 : 0;
  if (lines > 1 || val.length > 80) {
    meta.hidden = false;
    $("#cline-info").textContent = `${lines} line${lines > 1 ? "s" : ""} · ${val.length} char${val.length === 1 ? "" : "s"}`;
  } else {
    meta.hidden = true;
  }
}

function autosize(t) {
  if (document.querySelector(".composer.expanded")) {
    t.style.height = "100%";
    updateInputStats(t);
    return;
  }
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight + 2, innerHeight * 0.42) + "px";
  updateInputStats(t);
}

$("#cinput").value = preferences.drafts ? store.get("draft", "") : "";
autosize($("#cinput"));
$("#cinput").addEventListener("input", (e) => { autosize(e.target); const cs = typeof activeConvState === "function" ? activeConvState() : null; if (cs) cs.draft = e.target.value; if (preferences.drafts) { store.set("draft", e.target.value); if (typeof saveOpenConvsLocal === "function") saveOpenConvsLocal(); } });
$("#cinput").addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    e.preventDefault();
    const s = e.target.selectionStart, end = e.target.selectionEnd;
    e.target.value = e.target.value.substring(0, s) + "  " + e.target.value.substring(end);
    e.target.selectionStart = e.target.selectionEnd = s + 2;
    autosize(e.target);
    return;
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    if (document.querySelector(".composer.expanded")) {
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); sendChat(); }
      return;
    }
    if (preferences.send === "modifier" && !e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    sendChat();
  }
});

$("#cexpand").onclick = () => {
  const comp = document.querySelector(".composer");
  const isExp = comp.classList.toggle("expanded");
  $("#cexpand").title = isExp ? "Contract editor mode" : "Expand editor mode";
  $("#cexpand").setAttribute("aria-label", isExp ? "Contract editor" : "Expand editor");
  $("#cexpand").setAttribute("aria-pressed", String(isExp));
  const icon = $("#cexpand use");
  if (icon) icon.setAttribute("href", isExp ? "#i-shrink" : "#i-expand");
  autosize($("#cinput"));
  $("#cinput").focus();
};

// Thread | composer split: the height the user drags to becomes the input's
// minimum (content still grows it); persisted, double-click resets to auto.
let cinH = store.get("cin.h", 0);
const cinLayout = () => { $("#cinput").style.setProperty("--cin-h", cinH ? cinH + "px" : "0px"); autosize($("#cinput")); };
splitter($("#cin-split"), {
  axis: "y",
  get: () => -Math.max(cinH, $("#cinput").getBoundingClientRect().height),
  set: (v) => { cinH = -v; },
  min: () => -Math.max(80, Math.round($("#chat-col").clientHeight * 0.7)),
  max: () => -40,
  reset: () => { cinH = 0; },
  layout: cinLayout,
  save: () => store.set("cin.h", cinH),
});
cinLayout();

