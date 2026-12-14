// Patch apply/reject cards for model-proposed file edits.
// The server holds fs_patch/fs_write calls (routes/chat/patch-gate.ts) and
// proposes them over SSE; this module renders each proposal as a keyed card
// on the live assistant message (same discipline as the timeline: nodes are
// created once and updated in place via textContent, never innerHTML-rebuilt
// per chunk, so streaming never loses expanded state or scroll position),
// and posts the user's decision to POST /v1/chat/runs/:id/patch-decision.
// The decision outcome also persists in the transcript as the tool result
// (a rejected patch's role:tool message says PATCH_REJECTED), so the card
// itself is live-only — the record is not.
// Classic script: called at stream/paint time by ui/chat-stream.js and
// ui/chat-render.js. Pure helpers (diffStats, decisionLabel) are tested
// without a DOM in tests/chat_visibility_ui_test.ts.
const ChatPatchGate = (() => {
  // Count real +/- lines in a unified diff; ---/+++ headers are not changes.
  function diffStats(diff) {
    let additions = 0, deletions = 0;
    for (const line of String(diff ?? '').split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++;
      else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
    }
    return { additions, deletions };
  }
  function decisionLabel(state) {
    switch (state) {
      case 'pending': return 'Waiting for your patch decision — parked, never auto-rejected';
      case 'sending': return 'Sending decision…';
      case 'applied': return 'Applied';
      case 'rejected': return 'Rejected by you';
      case 'timed_out': return 'Timed out — rejected';
      default: return '';
    }
  }
  function proposalsOf(m) {
    const k = (m._m ??= {});
    return (k.patchProposals ??= []);
  }
  // A patch_proposal SSE frame: {run_id, round, proposal:{callId,name,path,diff,changed,created}, timeout_ms}
  function onProposal(m, frame) {
    const p = frame?.proposal;
    if (!p || !p.callId) return;
    const list = proposalsOf(m);
    const at = list.findIndex((x) => x.callId === p.callId);
    const entry = {
      callId: p.callId, name: p.name ?? 'fs_patch', path: p.path ?? '',
      diff: typeof p.diff === 'string' ? p.diff : '', changed: p.changed === true,
      created: p.created === true, runId: frame.run_id ?? '', timeoutMs: frame.timeout_ms ?? 0,
      state: 'pending',
    };
    if (at < 0) list.push(entry);
    else if (list[at].state === 'pending') list[at] = entry;
  }
  // A patch_decision SSE frame: {call_id, decision:'apply'|'reject', timed_out}
  function onDecision(m, frame) {
    const entry = proposalsOf(m).find((x) => x.callId === frame?.call_id);
    if (!entry || entry.state !== 'pending') return;
    entry.state = frame.timed_out ? 'timed_out' : (frame.decision === 'apply' ? 'applied' : 'rejected');
  }
  // Post one decision. Buttons disable while sending; on failure the card
  // returns to pending (the server never learned the decision, so the held
  // patch will time out as a reject — the card says so if that happens).
  async function decide(m, callId, decision) {
    const entry = proposalsOf(m).find((x) => x.callId === callId);
    if (!entry || entry.state !== 'pending' || !entry.runId) return false;
    if (typeof chatRequest !== 'function') throw new Error('chatRequest is unavailable');
    entry.state = 'sending';
    try {
      const res = await chatRequest(`/v1/chat/runs/${encodeURIComponent(entry.runId)}/patch-decision`, {
        method: 'POST', body: { call_id: callId, decision }, raw: true,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.error) throw new Error(body?.error?.message || `patch decision failed (HTTP ${res.status})`);
      entry.state = decision === 'apply' ? 'applied' : 'rejected';
      return true;
    } catch (e) {
      entry.state = 'pending';
      throw e;
    }
  }
  function buildCard(entry, m) {
    const card = document.createElement('div');
    card.className = 'patch-card';
    card.setAttribute('data-patch-call', entry.callId);
    const head = document.createElement('div');
    head.className = 'patch-head';
    const title = document.createElement('span');
    title.className = 'patch-title';
    head.appendChild(title);
    const stats = document.createElement('span');
    stats.className = 'patch-stats';
    head.appendChild(stats);
    const state = document.createElement('span');
    state.className = 'patch-state';
    head.appendChild(state);
    card.appendChild(head);
    const details = document.createElement('details');
    details.className = 'patch-diff';
    const summary = document.createElement('summary');
    summary.textContent = 'Show diff';
    details.appendChild(summary);
    const pre = document.createElement('pre');
    details.appendChild(pre);
    card.appendChild(details);
    const actions = document.createElement('div');
    actions.className = 'patch-actions';
    for (const decision of ['apply', 'reject']) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = decision === 'apply' ? 'Apply patch' : 'Reject patch';
      btn.setAttribute('data-decide', decision);
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await decide(m, entry.callId, decision);
        } catch (e) {
          if (typeof toast === 'function') toast(`Patch decision failed: ${e?.message || e}`, true);
        }
      });
      actions.appendChild(btn);
    }
    card.appendChild(actions);
    return card;
  }
  function updateCard(card, entry) {
    const title = card.querySelector('.patch-title');
    if (title) title.textContent = `${entry.name} · ${entry.path}${entry.created ? ' (new file)' : ''}`;
    const stats = card.querySelector('.patch-stats');
    if (stats) {
      const s = diffStats(entry.diff);
      stats.textContent = entry.changed ? `+${s.additions} −${s.deletions}` : 'no change';
    }
    const state = card.querySelector('.patch-state');
    if (state) state.textContent = decisionLabel(entry.state);
    const pre = card.querySelector('.patch-diff pre');
    if (pre && pre.textContent !== entry.diff) pre.textContent = entry.diff.slice(0, 6000);
    const actions = card.querySelector('.patch-actions');
    if (actions) actions.hidden = entry.state !== 'pending';
    for (const btn of card.querySelectorAll('[data-decide]')) btn.disabled = entry.state !== 'pending';
    card.setAttribute('data-patch-state', entry.state);
  }
  // Keyed reconcile of the proposal cards on one message element. Called
  // from paint() on every repaint; nodes are created once, updated in place.
  function paintPatchProposals(el, m) {
    const list = Array.isArray(m?._m?.patchProposals) ? m._m.patchProposals : [];
    let box = el.querySelector(':scope > .patch-gate');
    if (!list.length) { box?.remove(); return; }
    if (!box) {
      box = document.createElement('div');
      box.className = 'patch-gate';
      const md = el.querySelector('.md');
      if (md) el.insertBefore(box, md);
      else el.appendChild(box);
    }
    const seen = new Set();
    for (const entry of list) {
      seen.add(entry.callId);
      let card = null;
      for (const child of box.children) {
        if (child.getAttribute('data-patch-call') === entry.callId) { card = child; break; }
      }
      if (!card) { card = buildCard(entry, m); box.appendChild(card); }
      updateCard(card, entry);
    }
    for (const child of [...box.children]) {
      if (!seen.has(child.getAttribute('data-patch-call'))) child.remove();
    }
  }
  return { diffStats, decisionLabel, onProposal, onDecision, decide, paintPatchProposals };
})();
