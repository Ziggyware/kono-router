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
  // The server-derived run state leads when a frame has arrived; otherwise
  // the local activity phase stands (never a guessed state).
  const stateLabel = activity.runState && typeof ChatDeadlineView.state === 'function'
    ? ChatDeadlineView.state(activity.runState, activity.deadlines, now)
    : null;
  const lead = stateLabel ?? activity.phase;
  return `${lead} · ${elapsed}s elapsed${detail ? ` · ${detail}${elapsed >= stallSeconds ? ' · Stop to cancel' : ''}` : ''}${deadlines}`;
}

function busy(on) { $("#csend").hidden = on; $("#cstop").hidden = !on; globalThis.wspKit?.onBusy?.(on); }
// One-shot: the next reply runs the build gate even if it changes nothing (fix-errors).
let gateAlways = false;
// True only when the user pressed Stop for the current turn. A transport
// AbortError must never be reported as "stopped" (see the catch in complete()).
let userStopped = false;
// App Builder's Generate (studio.js) sets this just before sendChat(): the
// next complete() consumes it and runs as a builder request — fresh wire
// context (the phased build prompt only), an explicit output budget, and
// kono_builder for the server's deterministic builder policy. Length-
// continuation state rides on the object; complete() clears the slot at once.
let builderReq = null;
// The checkpoint does not store turn options; re-send them with the
// resume POST so an Expand/Build resume keeps its modes/tools/rounds/
// gate instead of continuing tool-less (live 2026-12-13).
function resumeOptionsBody(body) {
  const out = { stream: true };
  for (const [k, v] of Object.entries(body ?? {})) {
    if (k.startsWith("kono_") || k === "tools" || k === "reasoning_effort" || k === "temperature") out[k] = v;
  }
  return out;
}
async function complete(resumeRunId = null) {
  const breq = builderReq; builderReq = null;
  userStopped = false;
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
    model: settings.model,
    messages: [...(sys ? [{ role: "system", content: sys }] : []), ...(settings.directive ? [{ role: "system", content: settings.directive }] : []), ...wireHistory(conv.messages.slice(0, i))],
    temperature: Number($("#ptemp").value),
    ...settings.sampling,
    kono_continue: settings.kono_continue,
    kono_continue_rounds: settings.kono_continue_rounds,
    kono_modes: settings.modes,
    ...(settings.component ? { kono_component: settings.component } : {}),
    kono_preamble: settings.preamble,
    ...(settings.tests?.length ? { kono_tests: settings.tests } : {}),
    max_tokens: chatTokenBudget(conv.messages.slice(0, i), sys, settings.autoCap),
    stream,
    ...($("#peffort").value ? { reasoning_effort: $("#peffort").value } : {}),
    // Tools are supplied behind the scenes and the router runs the agent
    // loop server-side. The dashboard never forwards client tool
    // definitions and never asks the user to hand-feed tool results into
    // the prompt. Read-only modes send the restricted kono_tools list and
    // MUST NOT send tools:"auto" (that would override it) or a tools
    // array (client tools merge in).
    ...($("#pauto").checked ? {
      ...(settings.readOnly
        ? { kono_tools: settings.toolNames, kono_rounds: settings.rounds, kono_gate: "off", kono_ask_user: true }
        : {
          tools: "auto",
          kono_rounds: settings.rounds,
          // Model-proposed file patches are held for Apply / Reject in the chat
          // (routes/chat/patch-gate.ts); a decision timeout rejects safely.
          kono_patch_approval: true,
          // ask_user suspends the run on a tappable question card
          // (routes/chat/ask-user-gate.ts); never auto-answered below.
          kono_ask_user: true,
          ...(settings.runner && wsp.runnerOk ? { kono_runner: true } : {}),
          ...(gateAlways
            ? { kono_gate: "always" }
            : (settings.gate === "off" ? { kono_gate: "off" } : settings.gate === "always" ? { kono_gate: "always" } : {})),
          ...(settings.gateRounds ? { kono_gate_rounds: settings.gateRounds } : {}),
        }),      // Feature hints: server uses these as policy controls when supported.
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
  k.modes = settings.modes;
  k.modeLabels = settings.modeLabels;
  k.modeSummary = settings.summary;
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
  // Throttle holder for the periodic saveConv() calls inside streamInto
  // (ui/chat-stream.js): one holder per attempt() so resumes keep the
  // same throttle instead of re-saving on the first resumed chunk.
  const streamSave = { at: 0 };
  // One dispatch against the given wire messages, streamed into m. Split
  // out so a length-truncated builder reply continues into the SAME
  // message instead of starting a new one.
  const attempt = async (wireMessages, continuing = false) => {
    let offset = new TextEncoder().encode(m.content ?? '').length;
    const append = (text) => {
      m.content = chatAppendAt(m.content ?? '', text, offset);
      offset = new TextEncoder().encode(m.content).length;
    };
    // One-tap resume from the failure card: first attempt posts to the
    // run-resume endpoint instead of replaying the prompt.
    const res = resumeRunId && !continuing
      ? await chatRequest(`/v1/chat/runs/${encodeURIComponent(resumeRunId)}/resume`, { method: "POST", body: resumeOptionsBody(body), signal: controller.signal, raw: true })
      : await chatRequest("/v1/chat/completions", { method: "POST", body: { ...body, messages: wireMessages, ...(continuing ? { tools: [], kono_tools: false, kono_builder: false, tool_choice: "none", kono_gate: "off" } : {}) }, signal: controller.signal, raw: true });
    activity.signalAt = performance.now();
    progress(stream ? 'Waiting for router updates' : 'Waiting for buffered response');
    repaint();
    k.trace = (res.headers.get("traceparent") ?? "").split("-")[1] ?? "";
    if (isHtmlResponse(res)) {
      await res.body?.cancel().catch(() => {});
      throw new Error(res.ok ? "Router URL returned an HTML page, not the chat API — check Connection settings"
        : res.status === 429 ? "Rate limited (HTTP 429 from the host, before the router answered). Wait a minute and retry."
        : `HTTP ${res.status}: router returned an HTML error page — likely a host restart; retry.`);
    }
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      k.errorInfo = errorFrameInfo(j);
      throw new Error(res.status === 413 ? "Request too large. Reduce attachments or conversation size and try again." : `${res.status} ${cleanErrorText(j?.error?.message)}`.trim());
    }
    const degradedHeader = res.headers.get("x-kono-degraded") === "1";
    if (!stream) {
      const j = await res.json();
      if (j.error) { k.errorInfo = errorFrameInfo(j); throw new Error(cleanErrorText(j.error.message) || "Chat request failed"); }
      const msg = j.choices?.[0]?.message ?? {};
      const degraded = degradedHeader || j.kono?.degraded === true;
      Object.assign(k, { ttft: j.telemetry?.observed_ttft_ms, finish: j.choices?.[0]?.finish_reason, tuple: j.kono?.tuple_id, provider: j.provider, degraded, attempts: j.kono?.attempts ?? j.kono?.endpoints_attempted, rounds: j.kono?.tool_rounds, executed: j.kono?.tools_executed });
      if (degraded) {
        // A degraded body is a router status notice, never a model answer:
        // keep it out of m.content so it is neither rendered as an answer nor replayed.
        k.degradedNote = cleanErrorText(msg.content, 700);
        k.failureKind = j.kono?.failure_kind ?? k.failureKind;
        k.retryAfterSec = j.kono?.retry_after_sec ?? k.retryAfterSec;
        k.endpoints = j.kono?.endpoints_available ?? k.endpoints;
        k.errorInfo = errorFrameInfo(j);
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
      // streamInto (ui/chat-stream.js) takes the attempt's live state as
      // one object; see its header for what ctx carries.
      const streamCtx = { epoch, t0, activity, progress, repaint, append, signal: controller.signal, streamSave, degradedHeader, k, m };
      let pendingResume = await streamInto(res, !resumeRunId, streamCtx);
      // A gateway cutoff checkpoints the run server-side; resume it under
      // the same run id instead of replaying the prompt. Bounded by the
      // Deadline auto-continuations preference, like client-side continuation.
      // A failed resume surfaces its own error — never a silent partial turn.
      let resumeRounds = 0;
      while (pendingResume) {
        const maxResumes = preferences.deadlineContinuations ?? 2;
        if (resumeRounds >= maxResumes) throw new Error(maxResumes === 0
          ? `Run ${pendingResume} was checkpointed after a gateway cutoff, but automatic resume is disabled (Deadline auto-continuations is 0 in Settings). Raise it to resume automatically, or press Retry.`
          : `Run ${pendingResume} asked to resume again after ${maxResumes} resume attempt${maxResumes === 1 ? "" : "s"}. Press Retry to continue.`);
        resumeRounds++;
        k.resumeRounds = resumeRounds;
        const runId = pendingResume;
        pendingResume = null;
        progress(`Resuming checkpointed run ${runId} (${resumeRounds}/${maxResumes})`);
        repaint();
        // Transient resume failures (host restart/deploy 502, store
        // timeout 503, rate-limit 429, HTML error page, network cut)
        // retry with backoff WITHOUT consuming a resume round — the
        // checkpoint is durable, only the transport hiccuped. A live
        // claim (409) waits the same way. Only a real refusal fails.
        let rres = null;
        for (let transient = 0; ; transient++) {
          try {
            rres = await chatRequest(`/v1/chat/runs/${encodeURIComponent(runId)}/resume`, { method: "POST", body: resumeOptionsBody(body), signal: controller.signal, raw: true });
          } catch (e) {
            if (controller.signal.aborted || transient >= 3) throw new Error(`Resume of run ${runId} failed: ${e?.message || e}`);
            progress(`Resume connection cut; retrying (${transient + 1}/3)…`); repaint();
            await new Promise((r) => setTimeout(r, [2000, 5000, 10000][transient]));
            continue;
          }
          const html = isHtmlResponse(rres);
          const retryable = html || rres.status === 409 || rres.status === 429 || rres.status >= 500;
          if (rres.ok || !retryable || transient >= 3) break;
          await rres.body?.cancel().catch(() => {});
          progress(rres.status === 429
            ? `Rate limited; waiting to resume (${transient + 1}/3)…`
            : `Resume hit HTTP ${rres.status}; retrying (${transient + 1}/3)…`);
          repaint();
          await new Promise((r) => setTimeout(r, [2000, 5000, 10000][transient]));
        }
        if (isHtmlResponse(rres)) { await rres.body?.cancel().catch(() => {}); throw new Error(rres.status === 429
          ? `Resume of run ${runId} is rate limited (HTTP 429 from the host). Wait a minute, then press Resume — the checkpoint is saved.`
          : `Resume of run ${runId} failed: router returned an HTML error page (HTTP ${rres.status}) — likely a host restart; press Resume to try again.`); }
        if (!rres.ok) { const rj = await rres.json().catch(() => ({})); throw new Error(`Resume of run ${runId} failed (HTTP ${rres.status}): ${cleanErrorText(rj?.error?.message) || cleanErrorText(rj?.error?.code) || "no error detail from router — press Resume to retry"}`); }
        if ((rres.headers.get("content-type") ?? "").includes("application/json")) {
          const rj = await rres.json();
          if (rj.error) throw new Error(`Resume of run ${runId} failed: ${cleanErrorText(rj.error.message)}`);
          const msg = rj.choices?.[0]?.message ?? {};
          if (msg.content) append(msg.content);
          if (rj.choices?.[0]?.finish_reason) k.finish = rj.choices[0].finish_reason;
          if (rj.provider) k.provider = rj.provider;
          continue;
        }
        pendingResume = await streamInto(rres, false, streamCtx);
      }
      // streamInto returns undefined when a newer turn superseded this one;
      // do not let the post-stream code below run for a dead turn.
      if (epoch !== chatGeneration) return;
    }
  };
  try {
    let resumeMessages = body.messages;
    for (let retries = 0; ; retries++) {
      try { await attempt(resumeMessages, retries > 0); break; }
      catch (error) {
        // Never blindly replay tools: their side effects may already have happened.
        const deadlineResume = chatDeadlineError(error?.message) && retries < (preferences.deadlineContinuations ?? 2);
        // Salvage: earlier executed tools are fine
        // (continuation is text-only); only a pending tool call blocks.
        const pendingTools = Boolean(m.tool_calls?.length);
        if (controller.signal.aborted || epoch !== chatGeneration ||
            (deadlineResume && pendingTools) || !deadlineResume) throw error;
        k.deadlineContinuations = retries + 1;
        k.resumeByteOffset = new TextEncoder().encode(m.content).length;
        k.finish = null;
        progress(`Deadline reached; text-only continuation ${retries + 1} at byte ${k.resumeByteOffset}`);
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
    // Length continuation for ordinary chat (was builder-only), text-only.
    let lengthContinuations = 0;
    while (!breq && !k.error && !controller.signal.aborted && epoch === chatGeneration && k.finish === "length" && m.content && !m.tool_calls?.length && lengthContinuations < (preferences.deadlineContinuations ?? 2)) {
      lengthContinuations++;
      k.deadlineContinuations = lengthContinuations;
      k.finish = null;
      progress(`Output limit; continuing (${lengthContinuations})`);
      await attempt([...body.messages, { role: "assistant", content: m.content }, { role: "user", content: "Continue exactly where the output stopped. Output only the missing suffix, without repeating text or adding a preamble. Do not execute or repeat tools." }], true);
    }
  } catch (e) {
    k.partial = Boolean(textOf(m.content).trim() || m.tool_calls?.length);
    // Only a real Stop press is "stopped". A transport AbortError (or a
    // stream cut) is a connection failure, never a user action — and a
    // server stall is never "stopped" either.
    const aborted = controller.signal.aborted || e?.name === "AbortError";
    const message = userStopped ? "stopped"
      : aborted ? "Connection to the router was lost while streaming — the stream was cut before completion, not stopped by you. Retry to continue."
      : (e?.message || "Chat request failed");
    // No read-idle branch: its help text pointed at env vars and settings
    // the revamp removed (see the revamp test "timeoutHelp names no dead
    // env vars" — a read-idle error carries no timeoutHelp at all).
    if (chatDeadlineError(message) && message !== "stopped") {
      k.timeoutHelp = 'The server run wall budget ended this reply (KONO_RUN_WALL_BUDGET_MS). It usually continues on its own — see "Auto-continue after the answer is cut short" in Settings. The budget lives on the server, not in this browser.';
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
  globalThis.refreshRunsBanner?.();
  if (k.degraded) toast(degradedHeadline(k), true);
  // Files the agent wrote this turn show up in the workspace without waiting for the poll.
  const probePromise = k.touched ? wspProbe() : (wsp.open ? wsRefresh(true) : null);
  if (!degradedOnly && !k.partial) globalThis.wspKit?.onTurnDone?.(k, m, probePromise);
  // The dashboard declares no client tools: any call reaching it is the router's, so run it — never ask.
  // Exception: ask_user is the human's to answer, never auto-executed;
  // a held question resolves through its card, not /v1/tools/execute.
  const autoCalls = (m.tool_calls ?? []).filter((t) => (t.function?.name ?? t.name) !== 'ask_user');
  if (!k.error && autoCalls.length && !answeredIds(i).size && autoToolTurns++ < 4) {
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
    const calls = (m.tool_calls ?? []).filter((t) => (t.function?.name ?? t.name) !== 'ask_user');
    if (!calls.length) return;
    const d = await req("/v1/tools/execute", { method: "POST", admin: true, body: { calls } });
    if (epoch !== chatGeneration) return;
    calls.forEach((t, j) => {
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
$("#cstop").onclick = () => { userStopped = true; chatCtl?.abort(); };
