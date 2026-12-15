// Reattach banner: interrupted runs (gateway cutoff, disconnect, reload)
// stay resumable on the server (routes/chat/runs.ts). This panel lists
// the caller's checkpointed/stale-running runs and resumes them in place:
// salvaged streamed text seeds a new assistant message, then the server
// streams only the missing suffix (tools already executed are never
// re-run — the resume endpoint re-decides pending calls with fresh ids).
(function runsBanner() {
  const threadEl = document.querySelector("#thread");
  if (!threadEl) return;
  const banner = document.createElement("div");
  banner.id = "runs-banner";
  banner.hidden = true;
  banner.setAttribute("aria-label", "Interrupted runs");
  threadEl.before(banner);

  const dismissed = () => { try { return store.get("runs-dismissed", []); } catch { return []; } };
  const dismiss = (id) => { try { store.set("runs-dismissed", [...new Set([...dismissed(), id])]); } catch { /* private mode */ } };
  const age = (ts) => {
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
  };

  async function resumeRun(run, card) {
    const title = card.querySelector(".runs-banner-title");
    try {
      const full = await req(`/v1/chat/runs/${encodeURIComponent(run.runId)}?full=1`);
      const m = { role: "assistant", content: String(full.streamed_text ?? ""), _m: { live: true, created: Date.now(), resumedRun: run.runId } };
      const k = m._m;
      const t0 = performance.now();
      k.activity = { started: t0, progressAt: t0, signalAt: t0, buffered: false };
      conv.messages.push(m);
      const i = conv.messages.length - 1;
      const el = msgEl(m, i);
      thread.append(el);
      paint(el, m, i);
      pinThreadToBottom();
      const controller = new AbortController();
      chatCtl = controller;
      busy(true);
      const res = await chatRequest(`/v1/chat/runs/${encodeURIComponent(run.runId)}/resume`, {
        method: "POST", body: { stream: true }, signal: controller.signal, raw: true,
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        if (res.status === 404 && (j?.error?.code || j?.code) === "run_not_found") {
          // Checkpoint gone: the card can never resume — dismiss it
          // for good instead of re-offering a dead resume every load.
          dismiss(run.runId);
          card.remove();
          if (!banner.querySelector("[data-run]")) banner.hidden = true;
          throw new Error("That run's checkpoint is gone (host restart) — card dismissed; re-send the message to redo it.");
        }
        const diag = konoResponseDiag("resume run", "POST", `/v1/chat/runs/${encodeURIComponent(run.runId)}/resume`, res, { routerJson: j?.error !== undefined, code: j?.error?.code || "", routerMessage: cleanErrorText(j?.error?.message) });
        const e = new Error(konoDescribeCall(diag)); e.diag = diag; throw e;
      }
      for await (const { data } of sse(res, controller.signal)) {
        if (data === "[DONE]") break;
        if (!data) continue;
        const j = JSON.parse(data);
        if (j.error) throw new Error(cleanErrorText(j.error.message) || "Resume stream failed");
        if (j.kono?.type === "tool_round") {
          try { ChatDeadlineView.record(k, `Running tool round ${j.kono.round}: ${(j.kono.tools ?? []).map((t) => t.name).join(", ")}`, performance.now()); } catch { /* timeline is best-effort */ }
        }
        const d = j.choices?.[0]?.delta ?? {};
        if (d.content) { m.content += d.content; paint(el, m, i); pinThreadToBottom(); }
        if (j.choices?.[0]?.finish_reason) k.finish = j.choices[0].finish_reason;
        if (j.kono?.runId || j.kono?.run_id) k.runId = j.kono.runId ?? j.kono.run_id;
      }
      k.live = false;
      k.total = performance.now() - t0;
      paint(el, m, i);
      pinThreadToBottom();
      saveConv();
      banner.querySelector(`[data-run="${CSS.escape(run.runId)}"]`)?.remove();
      if (!banner.querySelector("[data-run]")) banner.hidden = true;
      toast("Run resumed and completed");
    } catch (e) {
      const message = controller?.signal.aborted || e?.name === "AbortError" ? "stopped" : (e?.message || "Resume failed");
      try {
        const m = conv.messages.at(-1);
        if (m?._m?.resumedRun === run.runId) { m._m.live = false; m._m.error = message; paint(thread.lastElementChild, m, conv.messages.length - 1); pinThreadToBottom(); saveConv(); }
      } catch { /* paint failure must not mask the original error */ }
      toast(message, true);
      refreshRunsBanner();
    } finally {
      chatCtl = null;
      busy(false);
    }
    if (title) title.textContent = "Interrupted run";
  }

  async function reconcileRun(run) {
    const note = window.prompt(`Reconcile run ${run.runId.slice(0, 8)}… — what happened to the old holder? (recorded with the run)`);
    if (!note || !note.trim()) return;
    try {
      await req(`/v1/chat/runs/${encodeURIComponent(run.runId)}/reconcile`, { method: "POST", body: { note: note.trim().slice(0, 300) } });
      toast("Run reconciled as ambiguous — safe to resume now");
      refreshRunsBanner();
    } catch (e) { toast(String(e?.message || e), true); }
  }

  // Wait-for-human reattach: a run suspended on an ask_user question
  // (status running, checkpointed prefix) must re-show its tappable
  // card after a reload, even before the run counts as stale/resumable.
  // The reattach listing is GET /v1/chat/runs/:id/questions; pending
  // questions render through the same ChatQuestionGate card as the
  // live stream. Resume stays disabled while a question is pending
  // (the server 409s question_pending); answering enables it.
  async function pendingQuestions(run) {
    if (typeof ChatQuestionGate === "undefined") return [];
    try {
      const data = await req(`/v1/chat/runs/${encodeURIComponent(run.runId)}/questions`);
      return (Array.isArray(data.questions) ? data.questions : [])
        .filter((q) => q.status === "pending" && (q.timeout_ms ?? 1) > 0);
    } catch { return []; }
  }

  async function refreshRunsBanner() {
    try {
      const data = await req("/v1/chat/runs?status=checkpointed,running&limit=10");
      const skip = new Set(dismissed());
      const candidates = (Array.isArray(data.runs) ? data.runs : []).filter((r) => !skip.has(r.runId));
      const withQuestions = await Promise.all(candidates.map(async (run) => ({ run, questions: await pendingQuestions(run) })));
      const runs = withQuestions.filter(({ questions }) => questions.length > 0); // interrupted-run cards removed (user Dec 14): only waiting-for-answer surfaces
      banner.replaceChildren(...runs.map(({ run, questions }) => {
        const card = document.createElement("div");
        card.className = "card runs-banner-card";
        card.dataset.run = run.runId;
        const head = document.createElement("div");
        head.className = "runs-banner-head";
        const title = document.createElement("span");
        title.className = "runs-banner-title";
        title.textContent = questions.length ? "Waiting for your answer" : "Interrupted run";
        const meta = document.createElement("span");
        meta.className = "dim";
        meta.textContent = `round ${run.toolRound ?? 0} · ${run.messageCount ?? 0} msgs · ${Math.max(0, Math.round((run.streamedTextBytes ?? 0) / 1024))} KB streamed · ${age(run.updatedAt)} ago${run.ambiguous ? " · ambiguous" : ""}`;
        head.append(title, meta);
        const actions = document.createElement("div");
        actions.className = "runs-banner-actions";
        const mk = (label, fn) => {
          const b = document.createElement("button");
          b.type = "button"; b.className = "btn q"; b.textContent = label;
          b.addEventListener("click", fn);
          return b;
        };
        const resumeBtn = mk("Resume", () => resumeRun(run, card));
        actions.append(
          resumeBtn,
          mk("Reconcile", () => reconcileRun(run)),
          mk("Dismiss", () => { dismiss(run.runId); card.remove(); if (!banner.querySelector("[data-run]")) banner.hidden = true; }),
        );
        card.append(head, actions);
        if (questions.length) {
          const host = document.createElement("div");
          host.className = "runs-banner-question";
          card.append(host);
          // Synthetic message carrying the live-question entries; the
          // gate paints/answers exactly as on the streaming message.
          const m = { role: "assistant", content: "", _m: {} };
          for (const q of questions) ChatQuestionGate.onQuestion(m, { run_id: run.runId, question: q });
          const syncResume = () => {
            const pending = (m._m.liveQuestions ?? []).some((e) => e.state === "pending" || e.state === "sending");
            resumeBtn.disabled = pending;
            resumeBtn.title = pending ? "Answer the question first, then resume" : "";
            if (!pending) title.textContent = "Interrupted run";
          };
          m._m.onQuestionSettled = () => { ChatQuestionGate.paintQuestions(host, m); syncResume(); };
          ChatQuestionGate.paintQuestions(host, m);
          syncResume();
        }
        return card;
      }));
      banner.hidden = runs.length === 0;
    } catch { banner.hidden = true; }
  }

  globalThis.refreshRunsBanner = refreshRunsBanner;
  refreshRunsBanner();
})();
