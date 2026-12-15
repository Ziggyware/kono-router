// Tappable ask_user question cards (wait-for-human, Packet A).
// The server holds the ask_user call and suspends the run
// (routes/chat/ask-user-gate.ts); this module renders each `question`
// SSE frame as a keyed card on the live assistant message — same
// discipline as the patch gate: nodes are created once and updated in
// place, never innerHTML-rebuilt per chunk, so streaming, focus and a
// half-typed free-text answer survive repaints. Tapping an option,
// sending free text, or skipping posts to
// POST /v1/chat/runs/:id/question-answer; the server resolves the
// question exactly once, so a duplicate tap gets a 409 and the card
// settles on the recorded outcome. The outcome also persists in the
// transcript as the ask_user tool result (post-hoc card in
// ui/chat-render-questions.js), so this card itself is live-only.
// Brutalist: flat, hard borders, monochrome + semantic state color,
// 44px tap targets, native buttons/input (keyboard accessible).
// Classic script: called at stream/paint time by ui/chat-stream.js and
// ui/chat-render.js. Pure helpers are tested without a DOM.
const ChatQuestionGate = (() => {
  function stateLabel(entry, now) {
    switch (entry.state) {
      case 'pending': {
        const left = Math.max(0, Math.ceil(((entry.expiresAt ?? 0) - (now ?? Date.now())) / 1000));
        if (entry.expiresAt && left <= 0) return 'Timed out — no answer';
        const mm = Math.floor(left / 60), ss = String(left % 60).padStart(2, '0');
        return entry.expiresAt ? `Waiting for your answer · ${mm}:${ss} left` : 'Waiting for your answer';
      }
      case 'sending': return 'Sending answer…';
      case 'answered': return 'Answered';
      case 'skipped': return 'Skipped by you';
      case 'timed_out': return 'Timed out — no answer';
      default: return '';
    }
  }
  function questionsOf(m) {
    const k = (m._m ??= {});
    return (k.liveQuestions ??= []);
  }
  // A question SSE frame: {run_id, round, question:{call_id, question, options, kind, expires_at, timeout_ms}}
  function onQuestion(m, frame) {
    const q = frame?.question;
    if (!q || !q.call_id) return;
    const list = questionsOf(m);
    const at = list.findIndex((x) => x.callId === q.call_id);
    const entry = {
      callId: q.call_id,
      runId: frame.run_id ?? '',
      question: typeof q.question === 'string' ? q.question : '',
      options: Array.isArray(q.options) ? q.options.filter((o) => typeof o === 'string' && o.trim()).slice(0, 8) : [],
      kind: q.kind === 'choice' || q.kind === 'confirm' || q.kind === 'free_text' ? q.kind : 'free_text',
      expiresAt: typeof q.expires_at === 'number' ? q.expires_at : (Date.now() + (q.timeout_ms ?? 300000)),
      state: 'pending',
      answer: '',
    };
    if (entry.kind === 'confirm' && entry.options.length === 0) entry.options = ['Yes', 'No'];
    if (at < 0) list.push(entry);
    else if (list[at].state === 'pending') list[at] = entry;
  }
  // A question_result SSE frame: {call_id, status, answer?} — the server's
  // word on how the question resolved (answer, skip, or timeout).
  function onResult(m, frame) {
    const entry = questionsOf(m).find((x) => x.callId === frame?.call_id);
    if (!entry) return;
    if (frame.status === 'answered' || frame.status === 'skipped' || frame.status === 'timed_out') {
      entry.state = frame.status;
      if (typeof frame.answer === 'string') entry.answer = frame.answer;
    }
  }
  // Post one answer. Controls disable while sending; a 409 means the
  // question already resolved (duplicate tap, skip, or timeout) and the
  // card settles on that recorded outcome instead of erroring. A real
  // failure returns the card to pending — the run is still waiting.
  async function answer(m, callId, payload) {
    const entry = questionsOf(m).find((x) => x.callId === callId);
    if (!entry || entry.state !== 'pending' || !entry.runId) return false;
    if (typeof chatRequest !== 'function') throw new Error('chatRequest is unavailable');
    entry.state = 'sending';
    try {
      const res = await chatRequest(`/v1/chat/runs/${encodeURIComponent(entry.runId)}/question-answer`, {
        method: 'POST',
        body: { call_id: callId, ...(payload?.skipped ? { skipped: true } : { answer: String(payload?.answer ?? '') }) },
        raw: true,
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 409 && body?.question?.status) {
        entry.state = body.question.status;
        if (typeof body.question.answer === 'string') entry.answer = body.question.answer;
        return true;
      }
      if (!res.ok || body?.error) throw new Error(body?.error?.message || `answer failed (HTTP ${res.status})`);
      entry.state = payload?.skipped ? 'skipped' : 'answered';
      if (!payload?.skipped) entry.answer = String(payload?.answer ?? '');
      return true;
    } catch (e) {
      if (entry.state === 'sending') entry.state = 'pending';
      throw e;
    }
  }
  // Immediate tap feedback: lock the card while the answer posts; the
  // SSE question_result frame then settles it (or a failure repaints it
  // back to pending via the next stream repaint).
  function lockCard(card) {
    for (const btn of card.querySelectorAll('button')) btn.disabled = true;
    const input = card.querySelector('.q-input');
    if (input) input.disabled = true;
  }
  function buildCard(entry, m) {
    const card = document.createElement('div');
    card.className = 'q-card';
    card.setAttribute('data-q-call', entry.callId);
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', 'Question from the assistant');
    const head = document.createElement('div');
    head.className = 'q-head';
    const title = document.createElement('span');
    title.className = 'q-title';
    title.textContent = 'Question';
    const state = document.createElement('span');
    state.className = 'q-state';
    state.setAttribute('aria-live', 'polite');
    head.appendChild(title);
    head.appendChild(state);
    card.appendChild(head);
    const text = document.createElement('p');
    text.className = 'q-text';
    card.appendChild(text);
    const opts = document.createElement('div');
    opts.className = 'q-opts';
    for (const option of entry.options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'q-opt';
      btn.textContent = option;
      btn.setAttribute('data-q-answer', option);
      btn.addEventListener('click', async () => {
        lockCard(card);
        try { await answer(m, entry.callId, { answer: option }); }
        catch (e) { if (typeof toast === 'function') toast(`Answer failed: ${e?.message || e}`, true); }
        finally { m._m?.onQuestionSettled?.(entry); }
      });
      opts.appendChild(btn);
    }
    card.appendChild(opts);
    const answerRow = document.createElement('p');
    answerRow.className = 'q-answer';
    answerRow.hidden = true;
    card.appendChild(answerRow);
    const free = document.createElement('div');
    free.className = 'q-free';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'q-input';
    input.placeholder = entry.options.length ? 'Or type your own answer' : 'Type your answer';
    input.setAttribute('aria-label', 'Your answer');
    // Unique view-state identity per question: without it every card's
    // answer box shares one identity and a rebuild can inject one
    // card's typed answer/caret into another.
    input.setAttribute('data-view-state-key', 'q:' + entry.callId);
    input.setAttribute('data-q-call', entry.callId);
    input.maxLength = 4000;
    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'q-send';
    send.textContent = 'Send answer';
    const submitFree = async () => {
      const value = input.value.trim();
      if (!value) { input.focus(); return; }
      lockCard(card);
      try { await answer(m, entry.callId, { answer: value }); }
      catch (e) { if (typeof toast === 'function') toast(`Answer failed: ${e?.message || e}`, true); }
      finally { m._m?.onQuestionSettled?.(entry); }
    };
    send.addEventListener('click', submitFree);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitFree(); }
    });
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'q-skip';
    skip.textContent = 'Skip';
    skip.addEventListener('click', async () => {
      lockCard(card);
      try { await answer(m, entry.callId, { skipped: true }); }
      catch (e) { if (typeof toast === 'function') toast(`Skip failed: ${e?.message || e}`, true); }
      finally { m._m?.onQuestionSettled?.(entry); }
    });
    free.appendChild(input);
    free.appendChild(send);
    free.appendChild(skip);
    card.appendChild(free);
    return card;
  }
  function updateCard(card, entry, now) {
    const expired = entry.state === 'pending' && entry.expiresAt && (now ?? Date.now()) >= entry.expiresAt;
    const displayState = expired ? 'timed_out' : entry.state;
    const text = card.querySelector('.q-text');
    if (text && text.textContent !== entry.question) text.textContent = entry.question;
    const state = card.querySelector('.q-state');
    if (state) state.textContent = stateLabel(entry, now);
    const answerRow = card.querySelector('.q-answer');
    if (answerRow) {
      const show = entry.state === 'answered' && entry.answer;
      answerRow.hidden = !show;
      if (show && answerRow.textContent !== entry.answer) answerRow.textContent = entry.answer;
    }
    const actionable = entry.state === 'pending' && !expired;
    const opts = card.querySelector('.q-opts');
    if (opts) opts.hidden = !actionable && entry.state !== 'sending';
    const free = card.querySelector('.q-free');
    if (free) free.hidden = !actionable && entry.state !== 'sending';
    for (const btn of card.querySelectorAll('button')) btn.disabled = !actionable;
    const input = card.querySelector('.q-input');
    if (input) input.disabled = !actionable;
    card.setAttribute('data-q-state', displayState);
  }
  // Keyed reconcile of the question cards on one message element. Called
  // from paint() on every repaint; nodes are created once, updated in
  // place (focus and typed text survive).
  function paintQuestions(el, m, now) {
    const list = Array.isArray(m?._m?.liveQuestions) ? m._m.liveQuestions : [];
    let box = el.querySelector(':scope > .q-gate');
    if (!list.length) { box?.remove(); return; }
    if (!box) {
      box = document.createElement('div');
      box.className = 'q-gate';
      const md = el.querySelector('.md');
      if (md) el.insertBefore(box, md);
      else el.appendChild(box);
    }
    const seen = new Set();
    for (const entry of list) {
      seen.add(entry.callId);
      let card = null;
      for (const child of box.children) {
        if (child.getAttribute('data-q-call') === entry.callId) { card = child; break; }
      }
      if (!card) { card = buildCard(entry, m); box.appendChild(card); }
      updateCard(card, entry, now);
    }
    for (const child of [...box.children]) {
      if (!seen.has(child.getAttribute('data-q-call'))) child.remove();
    }
  }
  return { stateLabel, onQuestion, onResult, answer, paintQuestions };
})();
