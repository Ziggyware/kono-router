// Server-reported countdowns are advisory snapshots, never client timeout clocks.
const ChatDeadlineView = Object.freeze({
  text(snapshot, now, warningSeconds = 10) {
    if (!snapshot) return 'Deadline telemetry not received yet';
    const age = Math.max(0, now - snapshot.at);
    if (age > 15000) return 'Deadline telemetry stale — router status unavailable';
    const parts = [];
    const countdown = (label, remaining) => {
      if (!Number.isFinite(remaining) || remaining < 0) return;
      const seconds = Math.max(0, Math.ceil((remaining - age) / 1000));
      parts.push(`${seconds <= warningSeconds ? '⚠ ' : ''}${label}: ~${seconds}s remaining`);
    };
    countdown('Request deadline', snapshot.global_remaining_ms);
    const read = snapshot.read_idle;
    if (read && Number.isFinite(read.budget_ms)) {
      if (read.remaining_ms !== null) countdown('Upstream read idle', read.remaining_ms);
      else parts.push(`Upstream idle timer paused (${Math.round(read.budget_ms / 1000)}s budget)`);
      if (Number.isFinite(read.bytes)) parts.push(`${read.bytes} upstream bytes received`);
    } else parts.push('Upstream read timer not active; first-token/tool limits may apply');
    const r = snapshot.routing;
    if (r) {
      const rp = [];
      if (r.phase_v2) rp.push(r.phase_v2);
      else if (r.phase) rp.push(r.phase);
      if (Number.isFinite(r.slo_remaining_ms) && r.slo_remaining_ms != null) rp.push(`first token ≤ ${Math.max(0, Math.ceil(r.slo_remaining_ms / 1000))}s`);
      if (r.bench_retry && r.bench_retry.elapsed_ago_ms < r.bench_retry.wait_ms + 5000) rp.push(`bench-reset retry ${r.bench_retry.attempt} after ${Math.ceil(r.bench_retry.wait_ms / 1000)}s wait (${r.bench_retry.lifted} lifted)`);
      if (r.last_failure) rp.push(`last failure: ${r.last_failure.kind}`);
      if (rp.length) parts.push('Routing: ' + rp.join(' · '));
    }
    return parts.join(' · ');
  },
  routingLabel(r) {
    if (!r) return null;
    if (r.bench_retry && r.bench_retry.elapsed_ago_ms < r.bench_retry.wait_ms + 5000) return `Bench-reset retry ${r.bench_retry.attempt} (${r.bench_retry.lifted} lifted, ${Math.ceil(r.bench_retry.wait_ms / 1000)}s wait)`;
    if (r.phase_v2 === 'degrade') return 'First-token SLO expired — answering with what remains';
    if (r.phase === 'routing' && r.phase_v2) return `Routing · ${r.phase_v2}${r.slo_remaining_ms != null ? ` · first token ≤ ${Math.max(0, Math.ceil(r.slo_remaining_ms / 1000))}s` : ''}`;
    return null;
  },
  // One-line plain-words label for the server-derived run state
  // (routes/chat/state.ts deriveRunState). The state and its cause come
  // from the server; this only words them. Unknown or absent states render
  // nothing — never a guessed label. `snapshot` is the latest deadlines
  // frame (routing + read_idle); `now` is performance.now().
  state(runState, snapshot, now) {
    if (!runState || typeof runState !== 'string') return null;
    const age = snapshot && Number.isFinite(snapshot.at) ? Math.max(0, now - snapshot.at) : 0;
    const r = snapshot?.routing;
    switch (runState) {
      case 'routing':
        return r?.phase_v2 ? `Routing · ${r.phase_v2}${r.slo_remaining_ms != null ? ` · first token ≤ ${Math.max(0, Math.ceil(r.slo_remaining_ms / 1000))}s` : ''}` : 'Routing to a model';
      case 'waiting_upstream':
        return 'Waiting for the first token';
      case 'streaming':
        return 'Receiving response';
      case 'stalled': {
        const rem = snapshot?.read_idle?.remaining_ms;
        if (!Number.isFinite(rem)) return 'Stalled — upstream silent';
        return `Stalled — upstream silent, ~${Math.max(0, Math.ceil((rem - age) / 1000))}s of silence budget left`;
      }
      case 'retrying': {
        if (r?.last_failure) return `Retrying — ${r.last_failure.kind}`;
        if (r?.bench_retry) return `Retrying — bench-reset retry ${r.bench_retry.attempt}`;
        return 'Retrying';
      }
      case 'running_tools':
        return 'Running tools';
      case 'awaiting_patch':
        return 'Waiting for your patch decision';
      case 'awaiting_answer':
        return 'Waiting for your answer';
      case 'verifying':
        return 'Verifying the build';
      case 'done':
        return 'Done';
      default:
        return null;
    }
  },
  record(meta, label, now) {
    const log = meta.communications ||= [];
    // Resume attempts mutate ONE line: consecutive resume/descriptor
    // labels replace the previous entry instead of spamming rows.
    const resumeish = /resum|stream cut|retrying send|rate-limit/i.test(label);
    const last = log.at(-1);
    if (resumeish && last && /resum|stream cut|retrying send|rate-limit/i.test(last.label)) {
      last.label = label;
      last.seconds = Math.max(0, Math.floor((now - meta.activity.started) / 1000));
    } else if (last?.label !== label) {
      log.push({ label, seconds: Math.max(0, Math.floor((now - meta.activity.started) / 1000)) });
    }
    if (log.length > 200) log.splice(0, log.length - 200);
  },
});
