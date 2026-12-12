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
      if (r.tier) rp.push(`Tier ${r.tier}/4 ${r.tier_label || ''}`.trim());
      else if (r.phase) rp.push(r.phase);
      if (Number.isFinite(r.tier_remaining_ms)) rp.push(`~${Math.ceil(Math.max(0, r.tier_remaining_ms - age) / 1000)}s tier left`);
      if (r.bench_retry && r.bench_retry.elapsed_ago_ms < r.bench_retry.wait_ms + 5000) rp.push(`bench-reset retry ${r.bench_retry.attempt} after ${Math.ceil(r.bench_retry.wait_ms / 1000)}s wait (${r.bench_retry.lifted} lifted)`);
      if (r.last_failure) rp.push(`last failure: ${r.last_failure.kind}`);
      if (rp.length) parts.push('Routing: ' + rp.join(' · '));
    }
    return parts.join(' · ');
  },
  canResumeIdle(message, retries, limit, hasText, hasTools) {
    return /TIMEOUT_UPSTREAM_READ_IDLE/.test(message || '') && retries < limit && hasText && !hasTools;
  },
  routingLabel(r) {
    if (!r) return null;
    if (r.bench_retry && r.bench_retry.elapsed_ago_ms < r.bench_retry.wait_ms + 5000) return `Bench-reset retry ${r.bench_retry.attempt} (${r.bench_retry.lifted} lifted, ${Math.ceil(r.bench_retry.wait_ms / 1000)}s wait)`;
    if (r.tier && r.phase === 'tier-exhausted' && r.last_failure) return `Tier ${r.tier} (${r.tier_label}) exhausted: ${r.last_failure.kind}`;
    if (r.tier && r.phase === 'routing') return `Routing tier ${r.tier}: ${r.tier_label}`;
    return null;
  },
  record(meta, label, now) {
    const log = meta.communications ||= [];
    if (log.at(-1)?.label !== label) log.push({ label, seconds: Math.max(0, Math.floor((now - meta.activity.started) / 1000)) });
    if (log.length > 200) log.splice(0, log.length - 200);
  },
});
