// Log dedupe: identical operational warnings (breaker OPEN, tier budget
// exhausted, pool failures) fire per attempt across all providers and
// spam the console. First occurrence logs immediately; repeats inside
// the window are counted and summarized once when the window expires
// or a different message arrives for the same key.
const seen = new Map<string, { msg: string; count: number; until: number; timer: number }>();

export function dedupeWarn(key: string, msg: string, windowMs = 60_000, log: (m: string) => void = console.warn): void {
  const now = Date.now();
  const cur = seen.get(key);
  if (cur && cur.msg === msg && now < cur.until) { cur.count++; return; }
  if (cur && cur.count > 1) log(`${cur.msg} (×${cur.count})`);
  if (cur) clearTimeout(cur.timer);
  log(msg);
  const entry = { msg, count: 1, until: now + windowMs, timer: 0 };
  entry.timer = setTimeout(() => {
    if (seen.get(key) === entry) {
      if (entry.count > 1) log(`${entry.msg} (×${entry.count})`);
      seen.delete(key);
    }
  }, windowMs) as unknown as number;
  (entry.timer as unknown as { unref?: () => void }).unref?.();
  seen.set(key, entry);
}

export function dedupeLogReset(): void {
  for (const e of seen.values()) clearTimeout(e.timer);
  seen.clear();
}
