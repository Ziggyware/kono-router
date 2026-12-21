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
  const stateLabel = activity.runState && typeof ChatDeadlineView.state === 'function'
    ? ChatDeadlineView.state(activity.runState, activity.deadlines, now)
    : null;
  const lead = stateLabel ?? activity.phase;
  // Attention budget: the status line says what is happening and for how
  // long — nothing else. Deadline/tier/timer telemetry is machinery; it
  // lives in chatActivityDetail (the line's title), not on screen.
  return `${lead} · ${elapsed}s${detail ? ` · ${detail}` : ''}`;
}
// Full telemetry for the status line's title/expand: one fact, one place.
function chatActivityDetail(activity, now) {
  if (!activity || activity.buffered) return '';
  return ChatDeadlineView.text(activity.deadlines, now, preferences.deadlineWarningSeconds);
}

// Composer is never locked: send stays visible while a reply streams
// (follow-ups queue per conversation); stop appears alongside it.
function busy(on) { $("#csend").hidden = false; $("#cstop").hidden = !on; globalThis.wspKit?.onBusy?.(on); }
let gateAlways = false;
let userStopped = false;
// builderReq: studio Generate's one-shot builder request.
let builderReq = null;
  // Resume re-sends turn options (checkpoint stores none).
function resumeOptionsBody(body) {
  const out = { stream: true };
  for (const [k, v] of Object.entries(body ?? {})) {
    if (k.startsWith("kono_") || k === "tools" || k === "reasoning_effort" || k === "temperature") out[k] = v;
  }
  return out;
}
async function complete(resumeRunId = null, csArg = null) {
  const cs = csArg ?? activeConvState();
  // One live run per conversation: a second complete() (double-clicked
  // retry/results, builder overlap) must not overwrite cs.ctl and orphan
  // the first stream's stop control. Follow-ups queue via sendChat.
  if (cs?.ctl) { toast("A reply is already streaming in this conversation — queue a follow-up or stop it first", true); return; }
  const breq = builderReq; builderReq = null;
  cs.userStopped = false; if (isActiveConv(cs)) userStopped = false;
  const max = $("#pmax").value.trim();
  if (max && (!Number.isSafeInteger(Number(max)) || Number(max) < 1 || Number(max) > 32768)) { toast("max tokens must be a whole number from 1 to 32768", true); return; }
  let settings;
  try { settings = generationSettings(); } catch (e) { toast(e.message, true); return; }
  const epoch = cs.generation;
  const live = () => epoch === cs.generation;
  const m = { role: "assistant", content: "", _m: { live: true, created: Date.now() } };
  const i = cs.conv.messages.push(m) - 1;
  const el = msgEl(m, i);
  if (isActiveConv(cs)) {
    thread.append(el);
    pinThreadToBottom();
  }
  const sys = $("#psys").value.trim();
  const stream = $("#pstream").checked;
  const body = {
    model: settings.model,
    messages: [...(sys ? [{ role: "system", content: sys }] : []), ...(settings.directive ? [{ role: "system", content: settings.directive }] : []), ...wireHistory(cs.conv.messages.slice(0, i))],
    temperature: Number($("#ptemp").value),
    ...settings.sampling,
    kono_continue: settings.kono_continue,
    kono_continue_rounds: settings.kono_continue_rounds,
    kono_modes: settings.modes,
    ...(cs.queuedTaskId ? { kono_queued_task_id: cs.queuedTaskId } : {}),
    ...(cs.queuedTaskIds?.length ? { kono_queued_task_ids: cs.queuedTaskIds } : {}),
    ...(cs.requestTasks?.length ? { kono_request_tasks: cs.requestTasks } : {}),
    ...(settings.component ? { kono_component: settings.component } : {}),
    kono_preamble: settings.preamble,
    ...(settings.tests?.length ? { kono_tests: settings.tests } : {}),
    max_tokens: chatTokenBudget(cs.conv.messages.slice(0, i), sys, settings.autoCap),
    stream,
    ...($("#peffort").value ? { reasoning_effort: $("#peffort").value } : {}),
    // Router runs the agent loop server-side; read-only modes send the
    // restricted kono_tools list and must not send tools:"auto".
    ...($("#pauto").checked ? {
      ...(settings.readOnly
        ? { kono_tools: settings.toolNames, kono_rounds: settings.rounds, kono_gate: "off", kono_ask_user: true }
        : {
          tools: "auto",
          kono_rounds: settings.rounds,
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
  cs.queuedTaskId = null; cs.queuedTaskIds = null; cs.requestTasks = null; // consumed into this run's body above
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
    if (!live() || !k.live) { clearInterval(activityTimer); return; }
    if (!isActiveConv(cs)) return;
    const node = el.querySelector('.chat-activity');
    if (node) node.textContent = chatActivityText(activity, performance.now());
  }, (globalThis.konoTiming?.('timing_chat_complete_1') ?? 1000));
  let frame = 0;
  const repaint = () => { if (!isActiveConv(cs)) { cs.unread = true; return; } if (frame) return; frame = requestAnimationFrame(() => { frame = 0; if (!isActiveConv(cs)) return; paint(el, m, i); pinThreadToBottom(); }); };
  const controller = new AbortController();
  cs.ctl = controller;
  if (isActiveConv(cs)) { chatCtl = controller; busy(true); paint(el, m, i); }
  if (typeof paintChatRail === "function") paintChatRail();
  const streamSave = { at: 0 };
  const attempt = async (wireMessages, continuing = false) => {
    // Wire (user 2026-12-20): display the raw data sent to and received
    // from the server as it is transmitted. The sink is append-only across
    // retries and continuation rounds — every transmission appears exactly
    // once on the message's wire view.
    const wire = typeof konoWire !== "undefined" ? konoWire.open(m._m) : null;
    let offset = new TextEncoder().encode(m.content ?? '').length;
    const append = (text) => {
      m.content = chatAppendAt(m.content ?? '', text, offset);
      offset = new TextEncoder().encode(m.content).length;
    };
    // Transient send failures before headers: generation never started, resend.
    const sendOnce = () => resumeRunId && !continuing
      ? chatRequest(`/v1/chat/runs/${encodeURIComponent(resumeRunId)}/resume`, { method: "POST", body: resumeOptionsBody(body), signal: controller.signal, raw: true, session: cs.session, wire })
      : chatRequest("/v1/chat/completions", { method: "POST", body: { ...body, messages: wireMessages, ...(continuing ? { tools: [], kono_tools: false, kono_builder: false, tool_choice: "none", kono_gate: "off" } : {}) }, signal: controller.signal, raw: true, session: cs.session, wire });
    const TRANSIENT_HTTP = [408, 425, 429, 500, 502, 503, 504];
    const sleepAbort = (ms) => new Promise((ok, no) => { const id = setTimeout(ok, ms); controller.signal.addEventListener("abort", () => { clearTimeout(id); no(controller.signal.reason); }, { once: true }); });
    // Resume resilience (ui/chat-resume.js): onState drives activity + task panel.
    const resumeOnState = (runId) => (s) => {
      k.resumeState = { ...s, runId };
      progress(s.diag ? konoDescribeCall(s.diag) + (s.state === "parked" ? "; checkpoint saved, parked — waiting to resume" : `; stream cut, resuming run ${runId}`)
        : s.state === "parked"
        ? `Run ${runId} parked — waiting to resume (${konoResumeCauseWords(s.cause)}); checkpoint saved`
        : `Stream cut (${konoResumeCauseWords(s.cause)}); resuming run ${runId} — attempt ${s.attempt}, next try in ${Math.ceil(s.nextInMs / 1000)}s`);
      repaint();
    };
    const resumeHealthProbe = async () => {
      try { return Boolean(await globalThis.konoHealth({ force: true })); }
      catch { return false; }
    };
    let res;
    if (resumeRunId && !continuing && typeof konoResumeFetch === "function") {
      res = await konoResumeFetch({
        runId: resumeRunId, send: sendOnce, healthProbe: resumeHealthProbe,
        onState: resumeOnState(resumeRunId), signal: controller.signal,
      });
      k.resumeState = null;
    }
    const sendPath = resumeRunId && !continuing ? `/v1/chat/runs/${encodeURIComponent(resumeRunId)}/resume` : "/v1/chat/completions";
    const sendPurpose = resumeRunId && !continuing ? "resume run" : "send message";
    k.diagHistory = [];
    for (let sendTries = 0; !res; sendTries++) {
      const sendT0 = performance.now();
      try {
        res = await sendOnce();
      } catch (e) {
        if (controller.signal.aborted || sendTries >= 8 || continuing || m.tool_calls?.length) throw e;
        // Breaker fail-fast / Retry-After floors the wait: retrying
        // sooner than the cooldown only re-fails locally or, worse,
        // re-piles the edge that just 429'd.
        const floorMs = e?.retryAfterSec ? Math.min(120000, e.retryAfterSec * 1000) : 0;
        const waitMs = Math.max(floorMs, Math.min(30000, 2000 * 2 ** sendTries + Math.random() * 500));
        const diag = e?.diag
          ? { ...e.diag, attempt: sendTries + 1, maxAttempts: 8, nextInMs: waitMs, explanation: `${e.diag.explanation || e.message}; retrying send` }
          : { purpose: sendPurpose, method: "POST", path: sendPath, status: 0, shape: "none", latencyMs: performance.now() - sendT0, attempt: sendTries + 1, maxAttempts: 8, nextInMs: waitMs, cause: "network", explanation: `connection failed before any response (${e?.message || "network error"}); generation never started, retrying send` };
        k.diagHistory.push({ attempt: sendTries + 1, status: diag.status ?? 0, shape: diag.shape ?? "none", latencyMs: diag.latencyMs, cause: diag.cause ?? "network" });
        k.errorDiag = { ...diag, history: [...k.diagHistory] };
        progress(konoDescribeCall(diag));
        repaint();
        await sleepAbort(waitMs);
        continue;
      }
      if (!TRANSIENT_HTTP.includes(res.status) || sendTries >= 8) break;
      // Router-JSON transient status: the router answered. A
      // providers-exhausted 502 / retryable:false must NOT be resent
      // — each resend re-runs full dispatch against dead providers
      // (the 502 storm). Only edge-shaped failures retry here.
      if (!isHtmlResponse(res)) {
        const peek = await res.clone().json().catch(() => null);
        const code = peek?.error?.code || peek?.code || "";
        const retryable = peek?.error?.retryable ?? peek?.retryable;
        if (peek && (retryable === false || code === "PROVIDERS_EXHAUSTED" || peek?.exhausted === true || peek?.error?.exhausted === true)) break;
        if (peek && res.status !== 429 && res.status !== 503) break; // router 500/502 JSON: surface, don't resend
      }
      const retryAfterSec = Number(res.headers.get("retry-after"));
      // Edge 429 (HTML): hard backoff 90s+ and health-gate the retry —
      // hammering at 1/2/4/8/16s keeps the edge limiter hot.
      const edge429 = res.status === 429 && isHtmlResponse(res);
      const waitMs = edge429
        ? Math.max(90000, Math.min(180000, (Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0)))
        : Math.min(45000, Math.max(Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0, 2000 * 2 ** sendTries + Math.random() * 500));
      const diag = konoResponseDiag(sendPurpose, "POST", sendPath, res, { latencyMs: performance.now() - sendT0, attempt: sendTries + 1, maxAttempts: 8, nextInMs: waitMs });
      const cause = konoCauseFor(diag)[0];
      diag.cause = cause; diag.explanation = konoCauseFor(diag)[1] + "; retrying send";
      k.diagHistory.push({ attempt: sendTries + 1, status: diag.status, shape: diag.shape, bytes: diag.bytes, latencyMs: diag.latencyMs, cause });
      k.errorDiag = { ...diag, history: [...k.diagHistory] };
      await res.body?.cancel().catch(() => {});
      res = null;
      progress(konoDescribeCall(diag));
      repaint();
      await sleepAbort(waitMs);
      if (edge429) {
        // Bounded gate: probe wait grows 5s -> 30s, total cap 5 min,
        // then the send loop's own attempt budget decides. The old
        // unbounded 5s poll hammered health for as long as the host
        // stayed down.
        let probeWait = 5000;
        const gateDeadline = performance.now() + 5 * 60 * 1000;
        while (!(await resumeHealthProbe())) {
          if (performance.now() >= gateDeadline) break;
          await sleepAbort(probeWait);
          probeWait = Math.min(30000, probeWait * 2);
        }
      }
    }
    activity.signalAt = performance.now();
    progress(stream ? 'Waiting for router updates' : 'Waiting for buffered response');
    repaint();
    k.trace = (res.headers.get("traceparent") ?? "").split("-")[1] ?? "";
    if (isHtmlResponse(res)) {
      const diag = konoResponseDiag(sendPurpose, "POST", sendPath, res, { history: k.diagHistory });
      k.errorDiag = diag;
      await res.body?.cancel().catch(() => {});
      const e = new Error(konoDescribeCall(diag)); e.diag = diag; throw e;
    }
    let resumeFellBack = false;
    if (!res.ok && resumeRunId && !continuing && res.status === 404) {
      // Checkpoint gone (host restarted with volatile storage, expired,
      // or owned by another session): resume 404 is not a dead end —
      // fall back to a fresh completion over the same messages.
      const peek = await res.clone().json().catch(() => ({}));
      if ((peek?.error?.code || peek?.code) === "run_not_found") {
        resumeFellBack = true;
        progress(`Checkpoint for run ${resumeRunId} is gone — restarting the turn fresh`);
        repaint();
        res = await chatRequest("/v1/chat/completions", { method: "POST", body: { ...body, messages: wireMessages }, signal: controller.signal, raw: true, session: cs.session, wire });
      }
    }
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      k.errorInfo = errorFrameInfo(j);
      const diag = konoResponseDiag(sendPurpose, "POST", sendPath, res, { routerJson: true, code: j?.error?.code || j?.code || "", retryable: j?.error?.retryable ?? j?.retryable, retryAfterSec: j?.error?.retry_after ?? j?.retry_after, cause: j?.error?.cause || j?.cause, routerMessage: res.status === 413 ? "Request too large. Reduce attachments or conversation size and try again." : cleanErrorText(j?.error?.message), history: k.diagHistory });
      k.errorDiag = diag;
      const e = new Error(konoDescribeCall(diag)); e.diag = diag; throw e;
    }
    const degradedHeader = res.headers.get("x-kono-degraded") === "1";
    if (!stream) {
      const j = await res.json();
      if (j.error) { k.errorInfo = errorFrameInfo(j); throw new Error(cleanErrorText(j.error.message) || "Chat request failed"); }
      const msg = j.choices?.[0]?.message ?? {};
      const degraded = degradedHeader || j.kono?.degraded === true;
      Object.assign(k, { ttft: j.telemetry?.observed_ttft_ms, finish: j.choices?.[0]?.finish_reason, tuple: j.kono?.tuple_id, provider: j.provider, degraded, attempts: j.kono?.attempts ?? j.kono?.endpoints_attempted, rounds: j.kono?.tool_rounds, executed: j.kono?.tools_executed });
      if (degraded) {
        // Degraded body is a status notice, never a model answer: keep out of m.content.
        k.degradedNote = cleanErrorText(msg.content, 20000);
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
      const bufText = (v) => typeof v === "string" ? v : Array.isArray(v) ? v.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("") : "";
      append(bufText(msg.content));
      Object.assign(m, { content: m.content, ...(bufText(msg.reasoning_content) ? { reasoning_content: (m.reasoning_content ?? "") + bufText(msg.reasoning_content) } : {}), ...(Array.isArray(msg.tool_calls) ? { tool_calls: msg.tool_calls.filter((t) => t && typeof t === "object") } : {}) });
      if (Array.isArray(j.kono?.tools_executed) && j.kono.tools_executed.length) {
        const touched = j.kono.tools_executed.some((t) => WSP_TOUCH.test(t.name || ""));
        if (touched) k.touched = true;
        if (isActiveConv(cs)) globalThis.wspKit?.onToolActivity?.(j.kono.tools_executed, touched); else if (touched) cs.workspaceDirty = true;
      }
    } else {
      const streamCtx = { epoch, live, cs, t0, activity, progress, repaint, append, signal: controller.signal, streamSave, degradedHeader, k, m };
      let pendingResume = await streamInto(res, !resumeRunId || resumeFellBack, streamCtx);
      // Gateway cutoff → resume under the same run id.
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
        // Transient resume failures retry on the resilience schedule, then park.
        const rres = await konoResumeFetch({
          runId,
          send: () => chatRequest(`/v1/chat/runs/${encodeURIComponent(runId)}/resume`, { method: "POST", body: resumeOptionsBody(body), signal: controller.signal, raw: true, session: cs.session, wire }),
          healthProbe: resumeHealthProbe,
          onState: resumeOnState(runId),
          signal: controller.signal,
        });
        k.resumeState = null;
        if (!rres.ok && rres.status === 404) {
          // Checkpoint lost mid-stream (restart/volatile storage):
          // continue text-only from the retained partial answer —
          // tools already executed are never replayed.
          const peek = await rres.clone().json().catch(() => ({}));
          if ((peek?.error?.code || peek?.code) === "run_not_found") {
            progress(`Checkpoint for run ${runId} is gone — continuing from retained text`);
            repaint();
            const cont = await chatRequest("/v1/chat/completions", { method: "POST", body: { ...body, tools: [], kono_tools: false, kono_builder: false, tool_choice: "none", kono_gate: "off", messages: [...wireMessages, ...(m.content ? [{ role: "assistant", content: m.content }, { role: "user", content: "Continue exactly after the retained assistant text. Output only the missing suffix, without repeating text or adding a preamble. Do not execute or repeat tools." }] : [])] }, signal: controller.signal, raw: true, session: cs.session, wire });
            if (!cont.ok) throw new Error(`Continuation after lost checkpoint failed (HTTP ${cont.status})`);
            pendingResume = await streamInto(cont, true, streamCtx);
            continue;
          }
        }
        if (!rres.ok) { const rj = await rres.json().catch(() => ({})); const diag = { purpose: "resume run", method: "POST", path: `/v1/chat/runs/${encodeURIComponent(runId)}/resume`, status: rres.status, shape: konoShapeFromHeaders(rres), routerJson: rj?.error !== undefined, code: rj?.error?.code || "", routerMessage: cleanErrorText(rj?.error?.message) || "no error detail from router — press Resume to retry" }; k.errorDiag = diag; const e = new Error(konoDescribeCall(diag)); e.diag = diag; throw e; }
        if ((rres.headers.get("content-type") ?? "").includes("application/json")) {
          const rj = await rres.json();
          if (rj.error) throw new Error(`Resume of run ${runId} failed: ${cleanErrorText(rj.error.message)}`);
          const msg = rj.choices?.[0]?.message ?? {};
          if (typeof msg.content === "string" && msg.content) append(msg.content);
          if (rj.choices?.[0]?.finish_reason) k.finish = rj.choices[0].finish_reason;
          if (rj.provider) k.provider = rj.provider;
          continue;
        }
        pendingResume = await streamInto(rres, false, streamCtx);
      }
      if (!live()) return;
    }
  };
  try {
    let resumeMessages = body.messages;
    for (let retries = 0; ; retries++) {
      try { await attempt(resumeMessages, retries > 0); break; }
      catch (error) {
        // Never blindly replay tools: their side effects may already have happened.
        const deadlineResume = chatDeadlineError(error?.message) && retries < (preferences.deadlineContinuations ?? 2);
        const pendingTools = Boolean(m.tool_calls?.length);
        if (controller.signal.aborted || !live() ||
            (deadlineResume && pendingTools) || !deadlineResume) throw error;
        k.deadlineContinuations = retries + 1;
        k.resumeByteOffset = new TextEncoder().encode(m.content).length;
        k.finish = null;
        progress(`Deadline reached; text-only continuation ${retries + 1} at byte ${k.resumeByteOffset}`);
        activity.deadlines = null;
        repaint(); saveConv(cs);
        resumeMessages = m.content
          ? [...body.messages, { role: 'assistant', content: m.content },
            { role: 'user', content: `Continue exactly after the retained assistant text (${k.resumeByteOffset} UTF-8 bytes). Output only the missing suffix, without repeating text, adding a preamble, or reopening fences. Do not execute or repeat tools.` }]
          : body.messages;
      }
    }
    if (controller.signal.aborted) throw controller.signal.reason;
    // Length-truncated builder replies continue in place, same message.
    while (breq && !k.error && k.finish === "length" && breq.continuations < 4) {
      breq.continuations++;
      k.finish = null;
      await attempt([...(sys ? [{ role: "system", content: sys }] : []), { role: "user", content: breq.prompt }, { role: "assistant", content: m.content ?? "" }, { role: "user", content: "Continue exactly where the output stopped. Do not repeat any content." }]);
    }
    // Length continuation for ordinary chat: text-only, same message.
    let lengthContinuations = 0;
    while (!breq && !k.error && !controller.signal.aborted && live() && k.finish === "length" && m.content && !m.tool_calls?.length && lengthContinuations < (preferences.deadlineContinuations ?? 2)) {
      lengthContinuations++;
      k.deadlineContinuations = lengthContinuations;
      k.finish = null;
      progress(`Output limit; continuing (${lengthContinuations})`);
      await attempt([...body.messages, { role: "assistant", content: m.content }, { role: "user", content: "Continue exactly where the output stopped. Output only the missing suffix, without repeating text or adding a preamble. Do not execute or repeat tools." }], true);
    }
  } catch (e) {
    if (e?.waiting === "patch_pending" && typeof ChatPatchGate !== "undefined") {
      for (const p of e.patchProposals ?? []) {
        ChatPatchGate.onProposal(m, { run_id: e.runId, round: p.round, proposal: p.proposal, timeout_ms: 0 });
      }
    }
    if (e?.waiting === "question_pending" && typeof ChatQuestionGate !== "undefined") {
      for (const q of e.questions ?? []) {
        ChatQuestionGate.onQuestion(m, { run_id: e.runId, question: q });
      }
    }
    if (e?.parked) {
      // Parked, not failed: checkpoint durable, one-tap Resume on the
      // failure card (k.parkedResume), task panel shows parked state.
      k.parkedResume = { runId: e.runId, cause: e.cause };
      k.resumeState = { state: "parked", runId: e.runId, cause: e.cause, attempts: e.attempts };
      k.runId = e.runId;
    }
    if (e?.diag) k.errorDiag = e.diag;
    k.partial = Boolean(textOf(m.content).trim() || m.tool_calls?.length);
    // Only a real Stop press is "stopped"; transport aborts are failures.
    const aborted = controller.signal.aborted || e?.name === "AbortError";
    if (aborted && !cs.userStopped) globalThis.konoSystemUpdate?.responseCut();
    const message = cs.userStopped ? "stopped"
      : aborted ? "System is updating — this page will reload when the update completes."
      : (e?.message || "Chat request failed");
    if (chatDeadlineError(message) && message !== "stopped") {
      k.timeoutHelp = 'The server run wall budget ended this reply (KONO_RUN_WALL_BUDGET_MS). It usually continues on its own — see "Auto-continue after the answer is cut short" in Settings. The budget lives on the server, not in this browser.';
    }
    // Duplicate resume lost the race to a finisher: settled, not an error.
    if (!e?.completed) k.error = e?.parked ? message : k.partial ? `Partial response — ${message}. Excluded from future model context.` : message;
  }
  clearInterval(activityTimer);
  if (!live()) return;
  const degradedOnly = Boolean(k.degraded) && !textOf(m.content).trim() && !m.tool_calls?.length;
  if (degradedOnly) {
    k.error ||= degradedHeadline(k);
    // Keep the status notice out of conversation history / future context.
    if (cs.conv.messages[i] === m) cs.conv.messages.splice(i, 1);
    m.content = "";
    m.reasoning_content = "";
  } else if (!m.content && m.tool_calls?.length) m.content = null;
  k.total = performance.now() - t0;
  k.chars = (m.content?.length ?? 0) + (m.reasoning_content?.length ?? 0);
  k.live = false;
  if (frame) cancelAnimationFrame(frame), frame = 0;
  if (cs.ctl === controller) cs.ctl = null;
  if (isActiveConv(cs)) {
    if (chatCtl === controller) chatCtl = null;
    busy(Boolean(cs.ctl));
    paint(el, m, i);
    pinThreadToBottom();
    updateModelHint();
  } else cs.unread = true;
  saveConv(cs);
  if (typeof paintChatRail === "function") paintChatRail();
  globalThis.refreshRunsBanner?.();
  if (k.degraded) toast(degradedHeadline(k), true);
  const probePromise = isActiveConv(cs) ? (k.touched ? wspProbe() : (wsp.open ? wsRefresh(true, { ifChanged: true }) : null)) : null;
  if (!isActiveConv(cs) && k.touched) cs.workspaceDirty = true;
  if (isActiveConv(cs) && !degradedOnly && !k.partial) globalThis.wspKit?.onTurnDone?.(k, m, probePromise);
  // Router-owned calls auto-execute; ask_user never does (its card owns it).
  const autoCalls = (m.tool_calls ?? []).filter((t) => (t.function?.name ?? t.name) !== 'ask_user');
  if (!k.error && autoCalls.length && !(isActiveConv(cs) && answeredIds(i).size) && cs.autoToolTurns++ < 4) {
    if (typeof wsp === "object") wsp.holdFix = true;
    // The probe is awaited so the tool results carry its findings, but a probe that
    // never settles (stalled build, silent connection) must not hold the turn: 45s cap.
    try { await Promise.race([Promise.resolve(probePromise).catch(() => null), new Promise((r) => setTimeout(r, globalThis.konoTiming?.('timing_turn_probe_cap') ?? 45000))]); await answerToolCalls(m, cs); }
    finally { if (typeof wsp === "object") { wsp.holdFix = false; if (!chatCtl) wspConBadge(); } }
  } else if (cs.queue.length) { await dispatchQueued(cs); }
}
let autoToolTurns = 0;
async function answerToolCalls(m, cs = activeConvState()) {
  const epoch = cs.generation;
  try {
    const calls = (m.tool_calls ?? []).filter((t) => (t.function?.name ?? t.name) !== 'ask_user');
    if (!calls.length) return;
    const d = await req("/v1/tools/execute", { method: "POST", admin: true, timeoutMs: 300000, body: { calls }, session: cs.session }); // never wait 30 min on a silent connection
    if (epoch !== cs.generation) return;
    calls.forEach((t, j) => {
      const r = d.results?.[j] ?? {};
      cs.conv.messages.push({ role: "tool", tool_call_id: t.id, name: t.function?.name ?? "", content: JSON.stringify(r.ok ? r.result : { error: r.error || r.code || "tool failed" }) });
    });
  } catch (e) { toast(e.message, true); return; }
  saveConv(cs); if (isActiveConv(cs)) renderThread(); await complete(null, cs);
}
// Queued follow-ups: composer never locks. A send during a live reply
// queues on that conversation (visible above the composer, cancellable)
// and dispatches in order the moment the current turn settles — even
// if the user has switched to another conversation meanwhile.
function paintQueueBar() {
  let bar = $("#cqueue");
  const cs = typeof activeConvState === "function" ? activeConvState() : null;
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "cqueue";
    bar.className = "cqueue";
    const composer = $("#cinput")?.closest(".composer") ?? $("#cinput")?.parentElement;
    composer?.parentElement?.insertBefore(bar, composer);
  }
  const q = cs?.queue ?? [];
  bar.hidden = !q.length;
  const html = q.map((item, i) => `<span class="cqueue-item">queued ${i + 1} · ${esc(typeof queuedTaskLabel === "function" ? queuedTaskLabel(item) : "task")}: ${esc(item.text)}<button type="button" data-dequeue="${i}" aria-label="Remove queued message">×</button></span>`).join("");
  // No data change → no view update (key includes the conversation,
  // whose queue the dequeue handlers close over).
  const key = `${cs?.id ?? ""}\n${html}`;
  if (bar._konoQueueKey === key) return;
  bar._konoQueueKey = key;
  bar.innerHTML = html;
  bar.querySelectorAll("[data-dequeue]").forEach((b) => b.onclick = () => { const [removed] = cs.queue.splice(Number(b.dataset.dequeue), 1); if (typeof cancelQueuedTask === "function") cancelQueuedTask(cs, removed); paintQueueBar(); if (typeof paintChatRail === "function") paintChatRail(); });
}
async function dispatchQueued(cs) {
  const next = cs.queue.shift();
  if (!next) return;
  if (isActiveConv(cs)) paintQueueBar();
  if (typeof paintChatRail === "function") paintChatRail();
  // The queued request was already made a task while it waited; activate
  // it now and hand its id to the run so the agent settles that task.
  cs.queuedTaskId = typeof activateQueuedTask === "function"
    ? await activateQueuedTask(cs, next)
    : null;
  cs.queuedTaskIds = next.taskIds?.filter(Boolean) ?? (cs.queuedTaskId ? [cs.queuedTaskId] : []);
  cs.conv.messages.push({ role: "user", content: next.content, _m: { created: next.created, ...(cs.queuedTaskId ? { taskId: cs.queuedTaskId } : {}),
    tasks: (next.taskPlan ?? []).map((task, i) => ({ id: next.taskIds?.[i] ?? `stream:queued:${next.created}:${i}`, title: task.title, status: i === 0 ? "active" : "pending", assignee: task.assignee, seq: i })) } });
  saveConv(cs);
  if (isActiveConv(cs)) renderThread(true);
  await complete(null, cs);
}
async function sendChat(opts = {}) {
  const cs = activeConvState();
  const text = $("#cinput").value.trim();
  if (!text && !attachments.length) return;
  try { generationSettings(); } catch (e) { toast(e.message, true); return; }
  const max = $("#pmax").value.trim();
  if (max && (!Number.isSafeInteger(Number(max)) || Number(max) < 1 || Number(max) > 32768)) { toast("max tokens must be a whole number from 1 to 32768", true); return; }
  if (!opts.auto && typeof wsp === "object") { wsp.autoChain = 0; wsp.chainWarned = false; }
  if (cs.ctl && cs.queue.length >= 20) { toast("Follow-up queue is full (20) — wait for the current reply or remove queued messages", true); return; }
  const content = attachments.length ? [{ type: "text", text }, ...attachments.map((url) => ({ type: "image_url", image_url: { url } }))] : text;
  $("#cinput").value = ""; store.del("draft"); cs.draft = ""; autosize($("#cinput"));
  attachments = []; cs.attachments = attachments; renderAttach();
  if (cs.ctl) {
    // While this reply runs, the queued request is processed into a
    // tracked task right away instead of waiting inert (chat-queue-tasks.js).
    cs.queue.push({ text, content, created: Date.now(), taskState: "pending" });
    if (typeof scheduleQueuedTaskSync === "function") scheduleQueuedTaskSync(cs);
    paintQueueBar();
    if (typeof paintChatRail === "function") paintChatRail();
    toast(`queued as a task — sends when this reply finishes (${cs.queue.length} waiting)`);
    return;
  }
  cs.autoToolTurns = 0; autoToolTurns = 0;
  globalThis.wspKit?.onSend?.(text, Boolean(builderReq), opts);
  // Proper tasks for this request, visible immediately (provisional
  // stream rows, cancelable — cancel stops the run); the agent creates
  // exactly these on the board first (kono_request_tasks).
  const plan = typeof requestTaskPlan === "function" ? requestTaskPlan(text) : [];
  cs.requestTasks = plan;
  const createdAt = Date.now();
  // Provisional rows are granular like the board: one FEATURE per planned
  // task plus its scope/design/implement/test/complete sub-tasks.
  const phases = typeof FEATURE_PHASES !== "undefined" ? FEATURE_PHASES : [];
  const provisional = [];
  plan.forEach((task, i) => {
    const fid = `stream:request:${createdAt}:${i}`;
    provisional.push({ id: fid, title: task.title, status: i === 0 ? "active" : "pending", assignee: task.assignee, seq: provisional.length, ...(phases.length ? { kind: "feature" } : {}) });
    phases.forEach((ph, j) => provisional.push({ id: `${fid}:${ph.kind}`, title: `${ph.label}: ${task.title}`, status: i === 0 && j === 0 ? "active" : "pending", assignee: task.assignee, seq: provisional.length, kind: ph.kind, parent: fid }));
  });
  const userMsg = { role: "user", content, _m: { created: createdAt,
    ...(provisional.length ? { tasks: provisional } : {}) } };
  cs.conv.messages.push(userMsg);
  saveConv(cs);
  renderThread(true);
  if (typeof syncTaskPin === "function") { taskPinSig = ""; syncTaskPin(); }
  await complete(null, cs);
  // Settle provisional rows so they never linger as active after the turn.
  if (userMsg._m.tasks) {
    const cancelled = typeof taskUserCancelled === "function" ? taskUserCancelled() : new Set();
    for (const task of userMsg._m.tasks) {
      if (cancelled.has(task.id) || cs.userStopped) task.status = "cancelled";
      // Never claim work finished that the board never recorded: a row
      // still open when the turn ends is blocked with the reason, not done.
      else if (task.status === "active" || task.status === "pending") {
        task.status = "blocked";
        task.evidence = "Turn ended before the agent recorded this task as complete on the board.";
      }
    }
    saveConv(cs);
    if (typeof syncTaskPin === "function") { taskPinSig = ""; syncTaskPin(); }
  }
}
$("#csend").onclick = sendChat;
$("#cstop").onclick = () => { const cs = activeConvState(); if (cs) { cs.userStopped = true; if (typeof cancelQueuedTask === "function") for (const item of cs.queue) cancelQueuedTask(cs, item); cs.queue = []; paintQueueBar(); cs.ctl?.abort(); } userStopped = true; };
