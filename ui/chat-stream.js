// One SSE chat response streamed into the live assistant message.
// Extracted verbatim from attempt() inside complete() in
// ui/chat-complete.js (Packet D resume work): the body is unchanged
// apart from the ctx parameter — the attempt's live state arrives as
// one object instead of closing over complete(). Loaded before
// ui/chat-complete.js; reads sse/cleanErrorText/hasRawHttpHeaders from
// ui/core.js, ChatDeadlineView from ui/chat-deadlines.js, and
// errorFrameInfo/konoRunFrame from ui/chat-error-info.js, all at call time.
// One SSE response streamed into m. Returns the run id when the server
// asks us to resume a checkpointed run, otherwise null. The resume
// endpoint's own leading resume frame is informational only
// (allowResume false): its content follows in the same stream.
async function streamInto(res, allowResume, ctx) {
  // Live state of the attempt() call that owns this stream, carried in
  // one object so this consumer can live outside complete(): the message
  // being streamed into (m), its metadata (k), the activity/progress
  // callbacks, the byte-append helper, the abort signal, the degraded
  // response header for this attempt, and the stream-save throttle
  // (streamSave.at persists across resume calls within one attempt,
  // exactly as the old closure variable did).
  const { epoch, live, cs, t0, activity, progress, repaint, append, signal, streamSave, degradedHeader, k, m } = ctx;
const isLive = live ?? (() => epoch === chatGeneration);
const convActive = () => !cs || isActiveConv(cs);
let rs0 = 0, sawDone = false, pendingResume = null;
// Tool-call delta index -> dense position in m.tool_calls (indices may
// arrive out of order; the stored array must never carry sparse holes).
const toolIndexPos = new Map((m.tool_calls ?? []).map((_, i) => [i, i]));
// F6: on a resumed stream (allowResume false) only the endpoint's
// LEADING resume frame is informational. A second resume frame means
// the resumed turn was cut off again — surface it as pendingResume so
// the caller's bounded resume loop re-resumes or errors, instead of
// swallowing it and ending the turn silently on [DONE].
let sawLeadingResume = false;
for await (const { data, comment } of sse(res, signal)) {
  if (!isLive()) return;
  activity.signalAt = performance.now();
  const hb = /routing attempts=(\d+)/.exec(comment);
  if (hb) { if (k.routing !== Number(hb[1])) { k.routing = Number(hb[1]); progress(`Routing · ${k.routing} attempts`); } repaint(); }
  if (data === "[DONE]") { sawDone = true; break; }
  if (!data) continue;
  // One malformed frame must not kill the turn (or its checkpoint/resume
  // path): count it, skip it, and let the terminal-frame checks below
  // decide whether the stream actually completed.
  let j;
  try { j = JSON.parse(data); } catch { k.malformedFrames = (k.malformedFrames ?? 0) + 1; continue; }
  if (!j || typeof j !== "object" || Array.isArray(j)) { k.malformedFrames = (k.malformedFrames ?? 0) + 1; continue; }
  if (j.error) { k.errorInfo = errorFrameInfo(j); throw new Error(cleanErrorText(j.error.message) || "Chat stream failed"); }
  // Every kono frame may carry the server-derived run state; the status
  // header renders it (ui/chat-deadlines.js state()), never guesses it.
  if (j.kono?.run_state && typeof j.kono.run_state === 'string') activity.runState = j.kono.run_state;
  if (degradedHeader || j.kono?.degraded === true) {
    k.degraded = true;
    k.provider = j.provider ?? k.provider;
    k.attempts = j.kono?.attempts ?? j.kono?.endpoints_attempted ?? k.attempts;
    k.failureKind = j.kono?.failure_kind ?? k.failureKind;
    k.retryAfterSec = j.kono?.retry_after_sec ?? k.retryAfterSec;
    k.endpoints = j.kono?.endpoints_available ?? k.endpoints;
    k.errorInfo = errorFrameInfo(j);
    const notice = j.choices?.[0]?.delta?.content;
    if (notice) k.degradedNote = cleanErrorText((k.degradedNote ?? "") + notice, 20000);
    if (j.choices?.[0]?.finish_reason) k.finish = j.choices[0].finish_reason;
    repaint();
    continue;
  }
  // Checkpoint/resume bookkeeping: record the run id (and byte offset)
  // so a cut-off turn can resume under the same run instead of
  // replaying the prompt. A resume frame ends this stream: the run was
  // checkpointed server-side after a gateway cutoff.
  const runFrame = konoRunFrame(j);
  if (runFrame) {
    if (runFrame.runId) { k.runId = runFrame.runId; k.checkpointSeq = runFrame.seq; k.resumeByteOffset = runFrame.byteOffset; }
    if (runFrame.type === "resume") {
      if (!allowResume && !sawLeadingResume) { sawLeadingResume = true; repaint(); continue; }
      const runId = runFrame.runId || k.runId;
      if (!runId) throw new Error("The router asked to resume a checkpointed run but sent no run id. Retry to continue.");
      pendingResume = runId;
      progress(`Run checkpointed after a gateway cutoff; resuming ${runId}`);
      break;
    }
    repaint();
    continue;
  }
  if (j.kono?.type === 'deadlines') {
    activity.deadlines = { ...j.kono, at: performance.now() };
    k.routing = j.kono.attempts ?? k.routing;
    const rLabel = ChatDeadlineView.routingLabel(j.kono.routing);
    if (rLabel && rLabel !== activity.lastRoutingLabel) { activity.lastRoutingLabel = rLabel; ChatDeadlineView.record(k, rLabel, performance.now()); }
    repaint(); // Transport status is not model progress; do not call progress().
    continue;
  }
  // A held model-proposed patch: show the diff with Apply / Reject. The
  // decision is posted by ui/chat-patch-gate.js; the server unblocks the
  // held tool round when it lands (or rejects on timeout).
  if (j.kono?.type === 'patch_proposal') {
    if (typeof ChatPatchGate !== 'undefined') ChatPatchGate.onProposal(m, j.kono);
    if (j.kono.run_id) k.runId = j.kono.run_id;
    progress('Patch proposed — waiting for your decision');
    repaint();
    continue;
  }
  if (j.kono?.type === 'patch_decision') {
    if (typeof ChatPatchGate !== 'undefined') ChatPatchGate.onDecision(m, j.kono);
    progress(j.kono.timed_out ? 'Patch decision timed out — rejected' : (j.kono.decision === 'apply' ? 'Patch applied' : 'Patch rejected'));
    repaint();
    continue;
  }
  // A held ask_user question: show the tappable card; the run is
  // suspended server-side until the answer lands (or it times out).
  if (j.kono?.type === 'question') {
    if (typeof ChatQuestionGate !== 'undefined') ChatQuestionGate.onQuestion(m, j.kono);
    if (j.kono.run_id) k.runId = j.kono.run_id;
    progress('Question — waiting for your answer');
    repaint();
    continue;
  }
  if (j.kono?.type === 'question_result') {
    if (typeof ChatQuestionGate !== 'undefined') ChatQuestionGate.onResult(m, j.kono);
    progress(j.kono.status === 'answered' ? 'Answer received; continuing'
      : j.kono.status === 'skipped' ? 'Question skipped; continuing'
      : 'Question timed out; continuing without an answer');
    repaint();
    continue;
  }
  if (j.kono?.type === 'activity') {
    const phases = { routing: 'Routing to a model', collecting_tool_call: 'Receiving model tool request', checking: 'Checking whether verification is needed' };
    if (phases[j.kono.stage]) progress(phases[j.kono.stage]);
    k.trace ||= j.kono.trace_id ?? '';
    repaint();
    continue;
  }
  // Router status frames carry bookkeeping only (empty choices): the
  // plane ran a tool round itself and is about to re-dispatch.
  if (j.kono?.type === "tool_round") {
    k.rounds = j.kono.round;
    const running = j.kono.stage === 'running';
    progress(running ? `Running tool round ${j.kono.round}: ${(j.kono.tools ?? []).map(t => t.name).join(', ') || 'tools'}` : `Tool round ${j.kono.round} finished; waiting for model`);
    k.toolRun = (j.kono.tools ?? []).map((t) => `${t.name}${t.status === "running" ? " …" : t.ok ? "" : " ✗"}`).join(", ");
    k.executed ??= [];
    for (const t of j.kono.tools ?? []) {
      const entry = { ...t, tool: t.name, round: j.kono.round };
      const at = k.executed.findIndex((old) => old.round === entry.round && ((old.id && old.id === entry.id) || (!old.id && old.name === entry.name && old.arguments === entry.arguments)));
      if (at < 0) k.executed.push(entry); else k.executed[at] = entry;
    }
    const touched = (j.kono.tools ?? []).some((t) => t.status !== "running" && WSP_TOUCH.test(t.name));
    if (touched) { k.touched = true; if (convActive()) wspProbe(); else if (cs) cs.workspaceDirty = true; }
    if (convActive()) globalThis.wspKit?.onToolActivity?.(j.kono.tools ?? [], touched);
    repaint();
    continue;
  }
  // The router caught a paused answer ("Let me write the code now.") and is
  // continuing the same response instead of returning the plan.
  // Provider failover progress: the router is walking providers and
  // will not surface an error until every one was tried.
  if (j.kono?.type === "failover") {
    progress(j.kono.message || `provider ${j.kono.provider} failed (${j.kono.kind}), trying next provider`);
    k.toolRun = `failover ${j.kono.failovers ?? ""}: ${j.kono.provider} (${j.kono.kind}) → next provider`.trim();
    k.failovers = j.kono.failovers ?? k.failovers;
    repaint();
    continue;
  }
  if (j.kono?.type === "stream_attempt" || j.kono?.type === "stream_attempt_batch") {
    if (typeof StreamRows !== 'undefined') StreamRows.onFrame(k, j.kono);
    repaint();
    continue;
  }
  if (j.kono?.type === "continuation") {
    progress('Continuing an incomplete response');
    k.toolRun = `continuing round ${j.kono.round} (${j.kono.kind})`;
    repaint();
    continue;
  }
  // The router's build gate sent the agent back: show why, keep streaming.
  if (j.kono?.type === "build_gate") {
    const g = j.kono;
    progress(`Verification found issues; continuing (round ${g.gate_round})`);
    k.gate = g.gate_round;
    k.toolRun = `build gate ${g.gate_round}: ` + [g.static_errors ? `${g.static_errors} static` : "", g.runtime_errors ? `${g.runtime_errors} runtime` : "", g.tests?.failed ? `${g.tests.failed} failing tests` : "", !g.static_errors && !g.runtime_errors && !g.tests ? "untested" : ""].filter(Boolean).join(", ") + " — continuing";
    k.touched = true;
    if (convActive()) { wspProbe(); globalThis.wspKit?.onGate?.(g); } else if (cs) cs.workspaceDirty = true;
    repaint();
    continue;
  }
  const d = j.choices?.[0]?.delta ?? {};
  // Delta text is a string in the OpenAI shape; some providers send text
  // parts. Anything else is ignored, never coerced into "[object Object]".
  const deltaText = (v) => typeof v === "string" ? v
    : Array.isArray(v) ? v.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("") : "";
  const contentText = deltaText(d.content);
  const reasoningText = deltaText(d.reasoning_content);
  const toolDeltas = Array.isArray(d.tool_calls) ? d.tool_calls : [];
  if (contentText || reasoningText || toolDeltas.length) progress(contentText ? 'Receiving response' : toolDeltas.length ? 'Receiving tool request' : 'Receiving model reasoning');
  if (!k.ttft && (contentText || reasoningText || toolDeltas.length)) k.ttft = performance.now() - t0;
  // The live strip (ui/chat-live-strip.js): the data being streamed in,
  // visible in real time — char count and the growing tail in true
  // stream order (reasoning and content interleaved as they arrive).
  if (contentText || reasoningText) {
    k.liveChars = (k.liveChars ?? 0) + contentText.length + reasoningText.length;
    k.liveTail = String((k.liveTail ?? "") + contentText + reasoningText).slice(-120);
    if (typeof j.model === "string" && j.model) k.liveModel = j.model;
  }
  if (reasoningText) { m.reasoning_content = (m.reasoning_content ?? "") + reasoningText; rs0 ||= performance.now(); }
  if (contentText) {
    append(contentText);
    if (m.content.length <= 1024 && hasRawHttpHeaders(m.content)) {
      m.content = ""; m.reasoning_content = ""; delete m.tool_calls;
      throw new Error("Upstream sent raw HTTP headers instead of a completion");
    }
    if (rs0 && !k.rsMs) k.rsMs = performance.now() - rs0;
  }
  for (const t of toolDeltas) {
    // A hostile/buggy index (1e9, -1, 1.5) must not sparse-allocate the
    // calls array; real rounds are capped far below 64 calls.
    if (!t || typeof t !== "object" || !Number.isInteger(t.index) || t.index < 0 || t.index >= 64) {
      k.malformedFrames = (k.malformedFrames ?? 0) + 1;
      continue;
    }
    m.tool_calls ??= [];
    if (!toolIndexPos.has(t.index)) toolIndexPos.set(t.index, m.tool_calls.length);
    const c = m.tool_calls[toolIndexPos.get(t.index)] ??= { id: typeof t.id === "string" ? t.id : "", type: typeof t.type === "string" ? t.type : "function", function: { name: "", arguments: "" } };
    if (typeof t.id === "string" && t.id) c.id = t.id;
    if (typeof t.function?.name === "string") c.function.name += t.function.name;
    const args = t.function?.arguments;
    if (typeof args === "string") c.function.arguments += args;
    else if (args && typeof args === "object") { try { c.function.arguments += JSON.stringify(args); } catch { /* unserializable: drop */ } }
  }
  if (j.provider) k.provider = j.provider;
  if (j.choices?.[0]?.finish_reason) k.finish = j.choices[0].finish_reason;
  if (j.kono) { k.tuple = j.kono.tuple_id ?? k.tuple; k.degraded ||= j.kono.degraded === true; k.rounds = j.kono.tool_rounds ?? k.rounds; k.localFallback ||= j.kono.local_fallback === true; if (j.kono.usage) k.usage = j.kono.usage; }
  if (performance.now() - streamSave.at > (globalThis.konoTiming?.('timing_stream_save') ?? 15000)) { streamSave.at = performance.now(); saveConv(cs); }
  repaint();
}
if (pendingResume) return pendingResume;
if (!sawDone && !signal.aborted && isLive()) {
  // Transport died without a terminal frame (host cut, proxy kill). If a
  // checkpoint frame already gave us the run id, resume from it through
  // the caller's bounded loop instead of failing with a generic cutoff
  // and discarding the executed tool rounds.
  if (k.runId && k.checkpointSeq) { progress(`Stream cut off; resuming checkpointed run ${k.runId}`); return k.runId; }
  throw new Error('The chat stream ended unexpectedly before completion; the response may be incomplete. Retry if needed.');
}
return null;
}
