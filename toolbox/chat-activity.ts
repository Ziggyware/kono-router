// Chat activity registry (leaf module, no imports): how many chat runs
// are executing in this process right now, and when the last one ended.
//
// Why: the RAG backfill shares a 512 MB host with live chat. Embedding
// windows must yield while a chat run is active (and for a short idle
// tail after it), or the backfill + resident embedder starve chat into
// errors and restart cycles (Dec 13, user order: "Pause the backfill
// so chat gets the host"). The chat layer registers each run here via
// routes/chat/resume-guard.ts registerActiveRun (stream + buffered
// paths both go through it); the backfill runner reads it through
// toolbox/rag-backfill-control.ts. A leaf module keeps both sides
// cycle-free: neither imports the other.

let activeRuns = 0;
let lastRunEndedAt = 0;

/** Mark one chat run in flight. Returns the idempotent end marker. */
export function trackChatRun(): () => void {
  activeRuns++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    activeRuns = Math.max(0, activeRuns - 1);
    lastRunEndedAt = Date.now();
  };
}

export function activeChatRunCount(): number {
  return activeRuns;
}

/** Epoch ms when the most recent chat run ended (0 = none this process). */
export function lastChatRunEndedAt(): number {
  return lastRunEndedAt;
}

/** Test seam: forget activity so a seeded scenario starts clean. */
export function resetChatActivityForTest(): void {
  activeRuns = 0;
  lastRunEndedAt = 0;
}
