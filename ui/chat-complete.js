// UTF-8 offsets describe retained text, never UTF-16 indices or network chunks.
function chatAppendAt(text, suffix, byteOffset) {
  if (new TextEncoder().encode(text).length !== byteOffset) throw new Error('Continuation offset changed');
  return text + suffix;
}
function chatDeadlineError(message) {
  return /request deadline exceeded|TIMEOUT_GLOBAL|overall deadline|stream exceeded|gateway'?s? time limit|exceeded the gateway|response exceeded/i.test(message || '');
}
// ---- completion ----
// A heartbeat shows a connection is alive, not that the model or tool advanced.
function chatActivityText(activity, now) {
  if (!activity) return '';
  const elapsed = Math.max(0, Math.floor((now - activity.started) / 1000));
  const quiet = Math.max(0, Math.floor((now - activity.progressAt) / 1000));
  const signal = Math.max(0, Math.floor((now - activity.signalAt) / 1000));
  const stallSeconds = (globalThis.konoTiming?.('timing_progress_stall') ?? 15000) / 1000;
  const detail = activity.buffered ? 'buffered response; intermediate progress unavailable' :
    quiet >= stallSeconds ? (signal < stallSeconds ? `no progress update for ${quiet}s; connection receiving data` : `no data or progress update for ${signal}s`) : '';
  const deadlines = activity.buffered ? '' : ` · ${ChatDeadlineView.text(activity.deadlines, now, preferences.deadlineWarningSeconds)}`;
  return `${activity.phase} · ${elapsed}s elapsed${detail ? ` · ${detail}${elapsed >= stallSeconds ? ' · Stop to cancel' : ''}` : ''}${deadlines}`;
}

function busy(on) { $("#csend").hidden = on; $("#cstop").hidden = !on; globalThis.wspKit?.onBusy?.(on); }
// One-shot: the next reply runs the build gate even if it changes nothing (fix-errors).
let gateAlways = false;
// App Builder's Generate (studio.js) sets this just before sendChat(): the
// next complete() consumes it and runs as a builder request — fresh wire
// context (the phased build prompt only), an explicit output budget, and
// kono_builder for the server's deterministic builder policy. Length-
// continuation state rides on the object; complete() clears the slot at once.
let builderReq = null;
async function complete() {
  const breq = builderReq; builderReq = null;
  const max = $("#pmax").value.trim();
  if (max && (!Number.isSafeInteger(Number(max)) || Number(max) < 1 || Number(max) > 32768)) { toast("max tokens must be a whole number from 1 to 32768", true); return; }
  let settings;
  try { settings = generationSettings(); } catch (e) { toast(e.message, true); return; }
  const epoch = chatGeneration;
  const m = { role: "assistant", content: "", _m: { live: true, created: Date.now() } };
  const i = conv.messages.push(m) - 1;
  const el = msgEl(m, i);
  thread.append(el);
  thread.scrollTop = thread.scrollHeight;
  const sys = $("#psys").value.trim();
  const stream = $("#pstream").checked;
  const body = {
    model: $("#pmodel").value.trim() || KONO_CONFIG.models.auto,
    messages: [...(sys ? [{ role: "system", content: sys }] : []), ...wireHistory(conv.messages.slice(0, i))],
    temperature: Number($("#ptemp").value),
    ...settings.sampling,
    kono_continue: settings.kono_continue,
    kono_continue_rounds: settings.kono_continue_rounds,
    max_tokens: chatTokenBudget(conv.messages.slice(0, i), sys),
    stream,
    ...($("#peffort").value ? { reasoning_effort: $("#peffort").value } : {}),
    // Tools are supplied behind the scenes: tools:"auto" attaches the
    // router's own tool plane and the router runs the agent loop server-
    // side. The dashboard never forwards client tool definitions and never
    // asks the user to hand-feed tool results into the prompt.
    ...($("#pauto").checked ? {
      tools: "auto",
      kono_rounds: settings.rounds,
      ...(settings.runner && wsp.runnerOk ? { kono_runner: true } : {}),
      ...(gateAlways
        ? { kono_gate: "always" }
        : (settings.gate === "off" ? { kono_gate: "off" } : settings.gate === "always" ? { kono_gate: "always" } : {})),
      ...(settings.gateRounds ? { kono_gate_rounds: settings.gateRounds } : {}),
      // Feature hints: server uses these as policy controls when supported.
      ...(settings.workspaceRag ? { kono_rag: true } : { kono_rag: false }),
    } : {}),
  };
  gateAlways = false;
  if (breq) {
    body.kono_builder = true;
    body.max_tokens = settings.builderTokens;
    body.temperature = settings.builderTemperature;
    body.messages = [...(sys ? [{ role: "system", content: sys }] : []), { role: "user", content: breq.prompt }];
  }
  const k = m._m, t0 = performance.now();
  const activity = k.activity = { phase: 'Connecting to router', started: t0, progressAt: t0, signalAt: t0, buffered: !stream };
  const progress = (phase) => { activity.phase = phase; activity.progressAt = performance.now(); ChatDeadlineView.record(k, phase, performance.now()); };
  const activityTimer = setInterval(() => {
    if (epoch !== chatGeneration || !k.live) { clearInterval(activityTimer); return; }
    const node = el.querySelector('.chat-activity');
    if (node) node.textContent = chatActivityText(activity, performance.now());
  }, (globalThis.konoTiming?.('timing_chat_complete_1') ?? 1000));
  let frame = 0;
  const repaint = () => { if (frame) return; frame = requestAnimationFrame(() => { frame = 0; const stick = nearBottom(); paint(el, m, i); if (stick) thread.scrollTop = thread.scrollHeight; }); };
  const controller = new AbortController();
  chatCtl = controller;
  busy(true);
  paint(el, m, i); // Show elapsed time even while waiting for response headers.
  let streamSaveAt = 0;
  // One dispatch against the given wire messages, streamed into m. Split
  // out so a length-truncated builder reply continues into the SAME
  // message instead of starting a new one.
  const attempt = async (wireMessages, continuing = false) => {
    let offset = new TextEncoder().encode(m.content ?? '').length;
    const append = (text) => {
      m.content = chatAppendAt(m.content ?? '', text, offset);
      offset = new TextEncoder().encode(m.content).length;
    };
    const res = await chatRequest("/v1/chat/completions", { method: "POST", body: { ...body, messages: wireMessages, ...(continuing ? { tools: [], kono_tools: false, kono_builder: false, tool_choice: "none", kono_gate: "off" } : {}) }, signal: controller.signal, raw: true });
    activity.signalAt = performance.now();
    progress(stream ? 'Waiting for router updates' : 'Waiting for buffered response');
    repaint();
    k.trace = (res.headers.get("traceparent") ?? "").split("-")[1] ?? "";
    if (isHtmlResponse(res)) {
      await res.body?.cancel().catch(() => {});
      throw new Error(res.ok ? "Router URL returned an HTML page, not the chat API — check Connection settings" : `HTTP ${res.status}: router returned an HTML error page`);
    }
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(res.status === 413 ? "Request too large. Reduce attachments or conversation size and try again." : `${res.status} ${cleanErrorText(j?.error?.message)}`.trim());
    }
    const degradedHeader = res.headers.get("x-kono-degraded") === "1";
    if (!stream) {
      const j = await res.json();
      if (j.error) throw new Error(cleanErrorText(j.error.message) || "Chat request failed");
      const msg = j.choices?.[0]?.message ?? {};
      const degraded = degradedHeader || j.kono?.degraded === true;
      Object.assign(k, { ttft: j.telemetry?.observed_ttft_ms, finish: j.choices?.[0]?.finish_reason, tuple: j.kono?.tuple_id, provider: j.provider, degraded, attempts: j.kono?.attempts ?? j.kono?.endpoints_attempted, rounds: j.kono?.tool_rounds, executed: j.kono?.tools_executed });
      if (degraded) {
        // A degraded body is a router status notice, never a model answer:
        // keep it out of m.content so it is neither rendered as an answer nor replayed.
        k.degradedNote = cleanErrorText(msg.content, 700);
        k.failureKind = j.kono?.failure_kind ?? k.failureKind;
        k.retryAfterSec = j.kono?.retry_after_sec ?? k.retryAfterSec;
        return;
      }
      const prior = m.content ?? "";
      if (hasRawHttpHeaders(prior + (msg.content ?? ""))) {
        m.content = ""; m.reasoning_content = ""; delete m.tool_calls;
        throw new Error("Upstream sent raw HTTP headers instead of a completion");
      }
      append(msg.content ?? "");
      Object.assign(m, { content: m.content, ...(msg.reasoning_content ? { reasoning_content: (m.reasoning_content ?? "") + msg.reasoning_content } : {}), ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) });
      if (Array.isArray(j.kono?.tools_executed) && j.kono.tools_executed.length) {
        const touched = j.kono.tools_executed.some((t) => WSP_TOUCH.test(t.name || ""));
        if (touched) k.touched = true;
        globalThis.wspKit?.onToolActivity?.(j.kono.tools_executed, touched);
      }
    } else {
      let rs0 = 0, sawDone = false;
      for await (const { data, comment } of sse(res, controller.signal)) {
        if (epoch !== chatGeneration) return;
        activity.signalAt = performance.now();
        const hb = /routing attempts=(\d+)/.exec(comment);
        if (hb) { if (k.routing !== Number(hb[1])) { k.routing = Number(hb[1]); progress(`Routing · ${k.routing} attempts`); } repaint(); }
        if (data === "[DONE]") { sawDone = true; break; }
        if (!data) continue;
        const j = JSON.parse(data);
        if (j.error) throw new Error(cleanErrorText(j.error.message) || "Chat stream failed");
        if (degradedHeader || j.kono?.degraded === true) {
          k.degraded = true;
          k.provider = j.provider ?? k.provider;
          k.attempts = j.kono?.attempts ?? j.kono?.endpoints_attempted ?? k.attempts;
          k.failureKind = j.kono?.failure_kind ?? k.failureKind;
          k.retryAfterSec = j.kono?.retry_after_sec ?? k.retryAfterSec;
          const notice = j.choices?.[0]?.delta?.content;
          if (notice) k.degradedNote = cleanErrorText((k.degradedNote ?? "") + notice, 700);
          if (j.choices?.[0]?.finish_reason) k.finish = j.choices[0].finish_reason;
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
          const touched = (j.kono.tools ?? []).some((t) => WSP_TOUCH.test(t.name));
          if (touched) { k.touched = true; wspProbe(); }
          globalThis.wspKit?.onToolActivity?.(j.kono.tools ?? [], touched);
          repaint();
          continue;
        }
        // The router caught a paused answer ("Let me write the code now.") and is
        // continuing the same response instead of returning the plan.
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
          wspProbe();
          globalThis.wspKit?.onGate?.(g);
          repaint();
          continue;
        }
        const d = j.choices?.[0]?.delta ?? {};
        if (d.content || d.reasoning_content || d.tool_calls?.length) progress(d.content ? 'Receiving response' : d.tool_calls?.length ? 'Receiving tool request' : 'Receiving model reasoning');
        if (!k.ttft && (d.content || d.reasoning_content || d.tool_calls)) k.ttft = performance.now() - t0;
        if (d.reasoning_content) { m.reasoning_content = (m.reasoning_content ?? "") + d.reasoning_content; rs0 ||= performance.now(); }
        if (d.content) {
          append(d.content);
          if (m.content.length <= 1024 && hasRawHttpHeaders(m.content)) {
            m.content = ""; m.reasoning_content = ""; delete m.tool_calls;
            throw new Error("Upstream sent raw HTTP headers instead of a completion");
          }
          if (rs0 && !k.rsMs) k.rsMs = performance.now() - rs0;
        }
        for (const t of d.tool_calls ?? []) {
          m.tool_calls ??= [];
          const c = m.tool_calls[t.index] ??= { id: t.id, type: t.type ?? "function", function: { name: "", arguments: "" } };
          if (t.id) c.id = t.id;
          c.function.name += t.function?.name ?? "";
          c.function.arguments += t.function?.arguments ?? "";
        }
        if (j.provider) k.provider = j.provider;
        if (j.choices?.[0]?.finish_reason) k.finish = j.choices[0].finish_reason;
        if (j.kono) { k.tuple = j.kono.tuple_id ?? k.tuple; k.degraded ||= j.kono.degraded === true; k.rounds = j.kono.tool_rounds ?? k.rounds; }
        if (performance.now() - streamSaveAt > (globalThis.konoTiming?.('timing_stream_save') ?? 5000)) { streamSaveAt = performance.now(); saveConv(); }
        repaint();
      }
      if (!sawDone && !controller.signal.aborted && epoch === chatGeneration) throw new Error('The chat stream ended unexpectedly before completion; the response may be incomplete. Retry if needed.');
    }
  };
  try {
    let resumeMessages = body.messages;
    for (let retries = 0; ; retries++) {
      try { await attempt(resumeMessages, retries > 0); break; }
      catch (error) {
        // Never blindly replay tools: their side effects may already have happened.
        const hasTools = Boolean(m.tool_calls?.length || k.executed?.length);
        const idleResume = ChatDeadlineView.canResumeIdle(error?.message, retries, preferences.idleContinuations, Boolean(m.content), hasTools);
        const deadlineResume = chatDeadlineError(error?.message) && retries < (preferences.deadlineContinuations ?? 2);
        // Deadline/gateway salvage: tools executed in EARLIER rounds are
        // fine (the continuation strips tools and asks only for the
        // missing text suffix); only a pending tool call in the cut-off
        // attempt itself blocks continuation, since its result is unknown.
        const pendingTools = Boolean(m.tool_calls?.length);
        if (controller.signal.aborted || epoch !== chatGeneration ||
            (idleResume && hasTools) || (deadlineResume && pendingTools) ||
            !(idleResume || deadlineResume)) throw error;
        k.deadlineContinuations = retries + 1;
        k.resumeByteOffset = new TextEncoder().encode(m.content).length;
        k.finish = null;
        progress(`${idleResume ? "Upstream went silent" : "Deadline reached"}; text-only continuation ${retries + 1} at byte ${k.resumeByteOffset}`);
        activity.deadlines = null;
        repaint(); saveConv();
        // Deadline with retained text continues the suffix; a deadline before
        // any text arrived retries the same prompt text-only (tools stripped
        // by attempt()'s continuing flag) instead of dying.
        resumeMessages = m.content
          ? [...body.messages, { role: 'assistant', content: m.content },
            { role: 'user', content: `Continue exactly after the retained assistant text (${k.resumeByteOffset} UTF-8 bytes). Output only the missing suffix, without repeating text, adding a preamble, or reopening fences. Do not execute or repeat tools.` }]
          : body.messages;
      }
    }
    if (controller.signal.aborted) throw controller.signal.reason;
    // A builder reply that hit the output ceiling continues in place: the
    // model picks up from its own partial output, in the same message.
    while (breq && !k.error && k.finish === "length" && breq.continuations < 4) {
      breq.continuations++;
      k.finish = null;
      await attempt([...(sys ? [{ role: "system", content: sys }] : []), { role: "user", content: breq.prompt }, { role: "assistant", content: m.content ?? "" }, { role: "user", content: "Continue exactly where the output stopped. Do not repeat any content." }]);
    }
    // Same length continuation for ordinary chat: a reply cut off at the
    // output ceiling (common in code generation) continues in place,
    // text-only, instead of ending mid-file. Bounded by the
    // Deadline auto-continuations preference; never replays tools.
    let lengthContinuations = 0;
    while (!breq && !k.error && !controller.signal.aborted && epoch === chatGeneration && k.finish === "length" && m.content && !m.tool_calls?.length && lengthContinuations < (preferences.deadlineContinuations ?? 2)) {
      lengthContinuations++;
      k.deadlineContinuations = lengthContinuations;
      k.finish = null;
      progress(`Output limit reached; continuing (${lengthContinuations})`);
      await attempt([...body.messages, { role: "assistant", content: m.content }, { role: "user", content: "Continue exactly where the output stopped. Output only the missing suffix, without repeating text or adding a preamble. Do not execute or repeat tools." }], true);
    }
  } catch (e) {
    k.partial = Boolean(textOf(m.content).trim() || m.tool_calls?.length);
    const message = controller.signal.aborted || e?.name === "AbortError" ? "stopped" : (e?.message || "Chat request failed");
    if (/TIMEOUT_UPSTREAM_READ_IDLE/.test(message)) {
      progress('Upstream read-idle deadline reached');
      k.timeoutHelp = 'The upstream stopped sending bytes. Router status frames do not extend this timer. Adjust KONO_UPSTREAM_READ_IDLE_MS in server settings if this provider needs longer; shorter request deadlines still apply. Text-only recovery is controlled by Read-idle text continuation attempts.';
    } else if (chatDeadlineError(message) && message !== "stopped") {
      k.timeoutHelp = 'The overall stream deadline was reached. Raise it with KONO_CHAT_OVERALL_DEADLINE_MS (or the per-mode KONO_CHAT_TIMEOUT_<MODE>_MS) in Settings → Server environment, and control automatic text-only continuation with Deadline auto-continuations in Settings. A limit emitting this message outside the router (client/proxy) cannot be changed here.';
    }
    k.error = k.partial ? `Partial response — ${message}. Excluded from future model context.` : message;
  }
  clearInterval(activityTimer);
  if (epoch !== chatGeneration) return;
  const degradedOnly = Boolean(k.degraded) && !textOf(m.content).trim() && !m.tool_calls?.length;
  if (degradedOnly) {
    k.error ||= degradedHeadline(k);
    // Drop the empty placeholder from conversation history so the status notice
    // is never saved or sent back to a model as a prior assistant turn. The
    // painted card stays on screen with a working retry button.
    if (conv.messages[i] === m) conv.messages.splice(i, 1);
    m.content = "";
    m.reasoning_content = "";
  } else if (!m.content && m.tool_calls?.length) m.content = null;
  k.total = performance.now() - t0;
  k.chars = (m.content?.length ?? 0) + (m.reasoning_content?.length ?? 0);
  k.live = false;
  if (frame) cancelAnimationFrame(frame), frame = 0;
  chatCtl = null;
  busy(false);
  const stick = nearBottom();
  paint(el, m, i);
  if (stick) thread.scrollTop = thread.scrollHeight;
  saveConv(); updateModelHint();
  if (k.degraded) toast(degradedHeadline(k), true);
  // Files the agent wrote this turn show up in the workspace without waiting for the poll.
  const probePromise = k.touched ? wspProbe() : (wsp.open ? wsRefresh(true) : null);
  if (!degradedOnly && !k.partial) globalThis.wspKit?.onTurnDone?.(k, m, probePromise);
  // The dashboard declares no client tools: any call reaching it is the router's, so run it — never ask.
  if (!k.error && m.tool_calls?.length && !answeredIds(i).size && autoToolTurns++ < 4) {
    // Hold auto-fix while client tool answers lead straight into another completion.
    if (typeof wsp === "object") wsp.holdFix = true;
    try { await probePromise; await answerToolCalls(m); }
    finally { if (typeof wsp === "object") { wsp.holdFix = false; if (!chatCtl) wspConBadge(); } }
  }
}
let autoToolTurns = 0;
async function answerToolCalls(m) {
  const epoch = chatGeneration;
  try {
    const d = await req("/v1/tools/execute", { method: "POST", admin: true, body: { calls: m.tool_calls } });
    if (epoch !== chatGeneration) return;
    m.tool_calls.forEach((t, j) => {
      const r = d.results?.[j] ?? {};
      conv.messages.push({ role: "tool", tool_call_id: t.id, name: t.function?.name ?? "", content: JSON.stringify(r.ok ? r.result : { error: r.error || r.code || "tool failed" }) });
    });
  } catch (e) { toast(`tool run failed: ${e.message}`, true); return; }
  saveConv(); renderThread(); await complete();
}
async function sendChat(opts = {}) {
  if (chatCtl) return;
  const text = $("#cinput").value.trim();
  if (!text && !attachments.length) return;
  autoToolTurns = 0;
  try { generationSettings(); } catch (e) { toast(e.message, true); return; }
  const max = $("#pmax").value.trim();
  if (max && (!Number.isSafeInteger(Number(max)) || Number(max) < 1 || Number(max) > 32768)) { toast("max tokens must be a whole number from 1 to 32768", true); return; }
  // A real user message (not a background auto-fix) resets the auto-fix chain cap.
  if (!opts.auto && typeof wsp === "object") { wsp.autoChain = 0; wsp.chainWarned = false; }
  globalThis.wspKit?.onSend?.(text, Boolean(builderReq), opts);
  const content = attachments.length ? [{ type: "text", text }, ...attachments.map((url) => ({ type: "image_url", image_url: { url } }))] : text;
  conv.messages.push({ role: "user", content, _m: { created: Date.now() } });
  $("#cinput").value = ""; store.del("draft"); autosize($("#cinput"));
  attachments = []; renderAttach();
  saveConv();
  // Full re-render: a pending tool-call card above drops its inputs once the user moves on.
  renderThread();
  await complete();
}
$("#csend").onclick = sendChat;
$("#cstop").onclick = () => chatCtl?.abort();
