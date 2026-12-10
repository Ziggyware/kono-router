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
    return parts.join(' · ');
  },
  canResumeIdle(message, retries, limit, hasText, hasTools) {
    return /TIMEOUT_UPSTREAM_READ_IDLE/.test(message || '') && retries < limit && hasText && !hasTools;
  },
  record(meta, label, now) {
    const log = meta.communications ||= [];
    if (log.at(-1)?.label !== label) log.push({ label, seconds: Math.max(0, Math.floor((now - meta.activity.started) / 1000)) });
    if (log.length > 24) log.splice(0, log.length - 24);
  },
});
