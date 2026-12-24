import { operationalNumber } from "./operational-settings.ts";
import { dedupeWarn } from "./log-dedupe.ts";
import { LEARN_CELL_PREFIX, LEARN_ARM_CELL_PREFIX, LESSON_PREFIX, LEARN_TTL_MS } from "../constants.ts";
export { LEARN_CELL_PREFIX, LEARN_ARM_CELL_PREFIX, LESSON_PREFIX, LEARN_TTL_MS };
// engine/learning.ts — learning subsystem, partitioned from engine.ts (originally main.ts).

import { emptyCell, effectivePosterior, betaMean, observeCell, shouldPruneLesson, correctionFor, pruneCells } from "../learning.ts";
import type { TaskClass, Lesson, GradedReward } from "../learning.ts";
import { LEARNING_CELLS, TENANT_EVIDENCE_MIN, kv, ARM_CELLS, LESSONS, MAX_LEARN_CELLS, L1_CACHE } from "../state.ts";
import { learnCellKey, tupleGlobalPosterior, armCellKey, logErr } from "../util.ts";
import { learningKappa, hydrateL1Cache } from "../hydrate.ts";
import { PROVIDER_BREAKER, PROVIDER_FATAL, PROVIDER_RATELIMIT_BENCH, TUPLE_SHAPE_QUARANTINE } from "../constants.ts";
import { providerFatalMs, providerRateLimitMs, shapeQuarantineMs, shapeQuarantineStrikes } from "./deadline.ts";
import type { MeshModelRecord, LearningCellRecord, ArmCellRecord, PendingDecision } from "../types.ts";
import { executeTool } from "../tools.ts";
import { kalmanObserve, clamp as clampNum, decorrelatedJitter } from "../math.ts";
import { breakerProviderId, syntheticRecord } from "./providers.ts";
import { atomicUpdateModel, atomicUpdateModelOrCreate } from "./core.ts";
import { classifyFailure } from "./dispatch/failure.ts";
import { logUnexpectedError } from "./error-diag.ts";
import { applyIntelObservation } from "./provider-intel.ts";
import { shapeForFailureKind, type ResponseShape } from "./dispatch/shape.ts";

/** Seed for lazy model-row creation: the catalog record for a tuple that
 *  has never been persisted (catalog sync seeds L1 only). */
export const modelSeedFor = (tupleId: string) => () => {
  const i = tupleId.indexOf("::");
  return syntheticRecord(tupleId.slice(0, i), tupleId.slice(i + 2));
};





/** Which scope reads for this tenant: its own cells only with real evidence. */
export function scopeFor(tenant: string, tuple: string, cls: TaskClass): string {
  if (tenant && tenant !== "global") {
    const own = LEARNING_CELLS.get(learnCellKey(tenant, tuple, cls));
    if (own && own.pulls >= TENANT_EVIDENCE_MIN) return tenant;
  }
  return "global";
}





export function contextualPosterior(
  r: MeshModelRecord,
  cls: TaskClass,
  tenant: string,
  now: number,
): { alpha: number; beta: number; mean: number; pulls: number; scope: string } {
  const scope = scopeFor(tenant, r.tuple_id, cls);
  const cell = LEARNING_CELLS.get(learnCellKey(scope, r.tuple_id, cls)) ?? emptyCell();
  const eff = effectivePosterior(cell, tupleGlobalPosterior(r, now), learningKappa());
  return { ...eff, mean: betaMean(eff.alpha, eff.beta), pulls: cell.pulls, scope };
}





/** CAS write for learning records (same discipline as the tool skills). */
export async function casLearn<T>(key: Deno.KvKey, seed: () => T, mutator: (cur: T) => T): Promise<T | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const entry = await kv.get<T>(key);
    const updated = mutator(entry.value ?? seed());
    const res = await kv.atomic().check(entry).set(key, updated).commit();
    if (res.ok) return updated;
    await new Promise((r) => setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * Math.min(10, operationalNumber("KONO_CAS_RETRY_JITTER_MS"))));
  }
  return null;
}





export async function updateLearnCell(scope: string, tuple: string, cls: TaskClass, reward: number, now: number): Promise<void> {
  const k = learnCellKey(scope, tuple, cls);
  const cur = LEARNING_CELLS.get(k) ?? { ...emptyCell(), scope, tuple_id: tuple, task_class: cls };
  LEARNING_CELLS.set(k, { ...observeCell(cur, reward, now), scope, tuple_id: tuple, task_class: cls });
  const saved = await casLearn<LearningCellRecord>(
    [LEARN_CELL_PREFIX, scope, tuple, cls],
    () => ({ ...emptyCell(), scope, tuple_id: tuple, task_class: cls }),
    (c) => ({ ...observeCell(c, reward, now), scope, tuple_id: tuple, task_class: cls }),
  );
  if (saved) LEARNING_CELLS.set(k, saved);
}





export async function updateArmCell(armId: string, cls: TaskClass, reward: number, now: number): Promise<void> {
  const k = armCellKey(armId, cls);
  const cur = ARM_CELLS.get(k) ?? { ...emptyCell(), arm_id: armId, task_class: cls };
  ARM_CELLS.set(k, { ...observeCell(cur, reward, now), arm_id: armId, task_class: cls });
  const saved = await casLearn<ArmCellRecord>(
    [LEARN_ARM_CELL_PREFIX, armId, cls],
    () => ({ ...emptyCell(), arm_id: armId, task_class: cls }),
    (c) => ({ ...observeCell(c, reward, now), arm_id: armId, task_class: cls }),
  );
  if (saved) ARM_CELLS.set(k, saved);
}





export async function updateLessonEfficacy(lesson: Lesson, reward: number, now: number): Promise<void> {
  const next = { ...observeCell(lesson, reward, now), id: lesson.id, taskClass: lesson.taskClass, failureSignature: lesson.failureSignature, correction: lesson.correction, createdAt: lesson.createdAt, pruned: lesson.pruned };
  if (shouldPruneLesson(next)) next.pruned = true;
  LESSONS.set(lesson.id, next);
  await kv.set([LESSON_PREFIX, lesson.id], next).catch(logErr);
}





export function lessonIdFor(cls: TaskClass, signature: string): string {
  let h = 0x811c9dc5;
  const s = `${cls}|${signature}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `lesson_${(h >>> 0).toString(16)}`;
}





/** A verified failure becomes a structured lesson: ledger entry for
 *  efficacy tracking + a memory_write copy through the existing plane. */
export async function writeLesson(cls: TaskClass, signature: string): Promise<void> {
  const id = lessonIdFor(cls, signature);
  if (LESSONS.has(id)) return;
  const lesson: Lesson = {
    ...emptyCell(),
    id,
    taskClass: cls,
    failureSignature: signature,
    correction: correctionFor(signature),
    createdAt: Date.now(),
    pruned: false,
  };
  LESSONS.set(id, lesson);
  await kv.set([LESSON_PREFIX, id], lesson).catch(logErr);
  try {
    await executeTool("memory_write", {
      text: `Router lesson [${cls}] ${signature}: ${lesson.correction}`,
      tags: ["kono-lesson", cls, signature],
      kind: "insight",
      importance: 0.7,
      source: "kono-router-learning",
    }, { caps: { kv, namespace: "router_lessons" }, admin: true });
  } catch (e) {
    logErr(e);
  }
}





/** Bounded KV growth: cap the contextual cells, evicting the stalest. */
export async function compactLearningCells(): Promise<void> {
  if (LEARNING_CELLS.size <= MAX_LEARN_CELLS) return;
  const all = [...LEARNING_CELLS.values()];
  const kept = new Set(pruneCells(all, MAX_LEARN_CELLS, Date.now()).map((c) => learnCellKey(c.scope, c.tuple_id, c.task_class)));
  for (const c of all) {
    const k = learnCellKey(c.scope, c.tuple_id, c.task_class);
    if (!kept.has(k)) {
      LEARNING_CELLS.delete(k);
      await kv.delete([LEARN_CELL_PREFIX, c.scope, c.tuple_id, c.task_class]).catch(() => {});
    }
  }
}





/** Fold one graded reward into every posterior the decision touched. */
export async function recordLearningReward(d: PendingDecision, graded: GradedReward): Promise<void> {
  const now = Date.now();
  await updateLearnCell("global", d.tupleId, d.taskClass, graded.reward, now).catch(logErr);
  if (d.tenant && d.tenant !== "global") {
    await updateLearnCell(d.tenant, d.tupleId, d.taskClass, graded.reward, now).catch(logErr);
  }
  await updateArmCell(d.armId, d.taskClass, graded.reward, now).catch(logErr);
  for (const id of d.lessonIds) {
    const lesson = LESSONS.get(id);
    if (lesson) await updateLessonEfficacy(lesson, graded.reward, now).catch(logErr);
  }
  compactLearningCells().catch(logErr);
}




export const BREAKER_FAIL_THRESHOLD = 6;




export const BREAKER_OPEN_MS = 300000;





// ============================================================================
// 7. ATOMIC TELEMETRY UPDATERS & CANARY VERIFICATION
// ============================================================================

// Scoreboard write coalescing (2026-12-14 host flapping): every hedged
// attempt used to fire its own atomic KV CAS (get + commit + retries
// against Turso) — top-K races, sweep waves (128 inflight) and hedge
// losses turned one chat into dozens of simultaneous KV writes.
// Observations now coalesce per tuple over a short window and flush
// with bounded concurrency: one KV write per tuple per window, at most
// FLUSH_CONCURRENCY writes in flight. L1 (the ordering cache) is
// updated optimistically at enqueue so cooldowns/scores apply to the
// next ranking immediately; the breaker already updates synchronously.
// The returned promise resolves after the flush lands, preserving the
// old await semantics for callers that check persistence.
type TupleMutator = (r: MeshModelRecord) => MeshModelRecord;
interface PendingTuple {
  mutators: TupleMutator[];
  create: boolean;
  waiters: Array<{ resolve: () => void; reject: (e: unknown) => void }>;
}
const pendingTuples = new Map<string, PendingTuple>();
let tupleFlushTimer: ReturnType<typeof setTimeout> | undefined;
let tupleFlushInFlight: Promise<void> | null = null;
export const tupleWriteStats = { enqueued: 0, coalesced: 0, writes: 0, flushes: 0 };
const TUPLE_FLUSH_CONCURRENCY = 4;
const TUPLE_FLUSH_MAX_TUPLES = 64;

function tupleFlushMs(): number {
  const n = Number(Deno.env.get("KONO_SCOREBOARD_FLUSH_MS"));
  return Number.isFinite(n) && n >= 0 ? Math.min(10_000, n) : 250;
}

function enqueueTupleUpdate(tupleId: string, mutator: TupleMutator, create: boolean): Promise<void> {
  tupleWriteStats.enqueued++;
  // Optimistic L1: ordering sees the observation before KV lands.
  const cached = L1_CACHE.get(tupleId);
  if (cached) {
    try { L1_CACHE.set(tupleId, mutator(cached)); } catch { /* flush replays it */ }
  }
  let pending = pendingTuples.get(tupleId);
  if (pending) {
    tupleWriteStats.coalesced++;
    pending.mutators.push(mutator);
    pending.create ||= create;
  } else {
    pending = { mutators: [mutator], create, waiters: [] };
    pendingTuples.set(tupleId, pending);
  }
  const done = new Promise<void>((resolve, reject) => pending!.waiters.push({ resolve, reject }));
  if (pendingTuples.size >= TUPLE_FLUSH_MAX_TUPLES) {
    void flushTupleRecords();
  } else if (!tupleFlushTimer) {
    tupleFlushTimer = setTimeout(() => { tupleFlushTimer = undefined; void flushTupleRecords(); }, tupleFlushMs());
  }
  return done;
}

/** Flush coalesced tuple observations to KV, bounded concurrency.
 *  Exported for tests/shutdown; safe to call concurrently. */
export async function flushTupleRecords(): Promise<void> {
  if (tupleFlushTimer) { clearTimeout(tupleFlushTimer); tupleFlushTimer = undefined; }
  if (tupleFlushInFlight) return tupleFlushInFlight;
  if (!pendingTuples.size) return;
  tupleFlushInFlight = (async () => {
    while (pendingTuples.size) {
      tupleWriteStats.flushes++;
      const batch = [...pendingTuples.entries()].slice(0, TUPLE_FLUSH_MAX_TUPLES);
      for (const [id] of batch) pendingTuples.delete(id);
      let i = 0;
      const worker = async () => {
        while (i < batch.length) {
          const [tupleId, pending] = batch[i++];
          const applyAll: TupleMutator = (r) => pending.mutators.reduce((acc, m) => m(acc), r);
          try {
            tupleWriteStats.writes++;
            if (pending.create) await atomicUpdateModelOrCreate(tupleId, modelSeedFor(tupleId), applyAll, { optimistic: false });
            else await atomicUpdateModel(tupleId, applyAll, 4, { optimistic: false });
            for (const w of pending.waiters) w.resolve();
          } catch (e) {
            for (const w of pending.waiters) w.reject(e);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(TUPLE_FLUSH_CONCURRENCY, batch.length) }, worker));
    }
  })().finally(() => { tupleFlushInFlight = null; });
  return tupleFlushInFlight;
}

/** Consecutive wrong-shape strikes per tuple — reset by any success. */
const SHAPE_STRIKES = new Map<string, number>();

const PROVIDER_FATAL_PREFIX = "provider_fatal_v1";
const PROVIDER_RATELIMIT_PREFIX = "provider_ratelimit_v1";

/** Hydrate persisted provider benches at boot so a restart does not amnesia
 *  providers whose credentials are known-dead (auth/credits/waf) or whose
 *  quota is known-exhausted (429, unexpired Retry-After). Expired entries are
 *  dropped and deleted. Called from the learning-boot path. */
export async function hydrateProviderFatal(): Promise<number> {
  const now = Date.now();
  let hydrated = 0;
  const loadInto = async (prefix: string, target: Map<string, number>): Promise<number> => {
    let n = 0;
    try {
      const iter = kv.list<{ until: number }>({ prefix: [prefix] });
      for await (const entry of iter) {
        const pid = entry.key[1];
        const until = Number(entry.value?.until ?? 0);
        if (typeof pid === "string" && until > now) { target.set(pid, until); n++; }
        else await kv.delete(entry.key).catch(() => {});
      }
    } catch (err) {
      logErr(err);
    }
    return n;
  };
  hydrated += await loadInto(PROVIDER_FATAL_PREFIX, PROVIDER_FATAL);
  hydrated += await loadInto(PROVIDER_RATELIMIT_PREFIX, PROVIDER_RATELIMIT_BENCH);
  return hydrated;
}

export async function recordTupleSuccess(
  tupleId: string,
  ttftMs: number,
  totalMs: number,
  estTokens: number,
  opts: { shape?: ResponseShape | string } = {},
): Promise<void> {
  PROVIDER_BREAKER.delete(breakerProviderId(tupleId));
  // A proven-good response lifts any fatal bench — the key works again.
  const pidSuccess = breakerProviderId(tupleId);
  PROVIDER_FATAL.delete(pidSuccess);
  kv.delete([PROVIDER_FATAL_PREFIX, pidSuccess ?? ""]).catch(() => {});
  PROVIDER_RATELIMIT_BENCH.delete(pidSuccess ?? "");
  if (pidSuccess) kv.delete([PROVIDER_RATELIMIT_PREFIX, pidSuccess]).catch(() => {});
  // …and any shape quarantine — the tuple emits real content again.
  SHAPE_STRIKES.delete(tupleId);
  TUPLE_SHAPE_QUARANTINE.delete(tupleId);
  const streamDurationSec = Math.max(0.05, (totalMs - ttftMs) / 1000);
  const observedTps = Math.min(800, Math.max(2, estTokens / streamDurationSec));

  const now = Date.now();
  await enqueueTupleUpdate(tupleId, (r) => {
    // Bayesian state-space update (ASCK v1): the Kalman gain is the optimal
    // learning rate, and the posterior variance feeds the hedge/kill quantiles.
    const posterior = kalmanObserve({
      mu: r.ewma_log_ttft ?? Math.log(Math.max(1, r.ewma_ttft_ms)),
      variance: clampNum(r.ewmv_log_ttft ?? 0.25, 0.01, 2.5),
      updatedAtMs: r.log_ttft_updated_at ?? 0,
    }, ttftMs, now);
    return {
      ...r,
      // Provider-intelligence scoreboard: real-traffic sample + shape
      // verdict, persisted in the same atomic KV write.
      ...applyIntelObservation(r, { ok: true, shape: opts.shape ?? "plain_text" }, now),
      ewma_log_ttft: posterior.mu,
      ewmv_log_ttft: posterior.variance,
      log_ttft_updated_at: posterior.updatedAtMs,
      last_success_at: now,
      ewma_ttft_ms: Math.exp(posterior.mu),
      ewma_tps: 0.3 * observedTps + 0.7 * r.ewma_tps,
      alpha_success: Math.min(50, (r.alpha_success || 2.0) * 0.95 + 1.0),
      beta_failure: Math.max(1.0, (r.beta_failure || 1.0) * 0.95),
      iq_verified: Math.min(1.0, (r.iq_verified || 0.55) + 0.15),
      success_count: r.success_count + 1,
      failure_streak: 0,
      cooldown_until: 0,
      last_error: null,
    };
  }, true);
}





/** Un-bench everything: clear every tuple cooldown that is still in the
 *  future (plus its failure streak) and drop every open provider breaker.
 *  Returns how many benches were actually lifted, so callers can tell a
 *  rate-limit wall (benches existed) from a genuinely empty catalog
 *  (nothing to reset — retrying would be pointless). */
export async function resetBenchedEndpoints(now = Date.now()): Promise<number> {
  let lifted = 0;
  const records = await hydrateL1Cache().catch(() => null);
  if (records) {
    const jobs: Array<Promise<void>> = [];
    for (const rec of records.values()) {
      if (rec.cooldown_until > now) {
        lifted++;
        jobs.push(atomicUpdateModel(rec.tuple_id, (r) => ({ ...r, cooldown_until: 0, failure_streak: 0 })).catch(() => undefined));
      }
    }
    await Promise.all(jobs);
  }
  for (const [pid, st] of [...PROVIDER_BREAKER]) {
    if (st.openUntil > now || st.fails > 0) { PROVIDER_BREAKER.delete(pid); lifted++; }
  }
  for (const [pid, until] of [...PROVIDER_FATAL]) {
    if (until > now) { PROVIDER_FATAL.delete(pid); lifted++; }
  }
  for (const [pid, until] of [...PROVIDER_RATELIMIT_BENCH]) {
    if (until > now) { PROVIDER_RATELIMIT_BENCH.delete(pid); lifted++; }
  }
  return lifted;
}

export async function recordTupleFailure(tupleId: string, errMsg: string): Promise<void> {
  const now = Date.now();
  // A programmer fault reaching here as bare text (undefined.replace)
  // has already lost its stack at the caller; flag it so the missing
  // stack is itself visible. Hedge logs the full dump upstream.
  logUnexpectedError("recordTupleFailure (stack already lost at caller)", errMsg, { tuple: tupleId });
  const f = classifyFailure(errMsg);
  // Request-local failures (safety filter on a long conversation, context window
  // overflow, client abort) say nothing about whether the endpoint is healthy.
  // Record them for observability WITHOUT benching the model for 15 minutes,
  // poisoning its posterior, or tripping the provider circuit breaker.
  if (!f.penalizesModel) {
    await enqueueTupleUpdate(tupleId, (r) => ({
      ...r,
      ...applyIntelObservation(r, { ok: false, failureKind: f.kind, shape: shapeForFailureKind(f.kind, f.message) ?? undefined }, now),
      last_error: f.message.slice(0, 200),
    }), true);
    return;
  }
  const pid = breakerProviderId(tupleId);
  // Credential-level failures: bench the whole provider for a long window.
  // Retrying siblings behind the same dead key just re-proves the obvious.
  if (pid && ["auth", "credits", "waf_challenge"].includes(f.kind)) {
    const ms = providerFatalMs();
    if (ms > 0) {
      const until = now + ms;
      PROVIDER_FATAL.set(pid, until);
      // Persist so a process restart doesn't amnesia-benched providers: without
      // this, every redeploy re-probes dead credentials at full volume.
      kv.set([PROVIDER_FATAL_PREFIX, pid], { until, kind: f.kind, at: now }).catch(logErr);
    }
  }
  // 429 / anonymous-quota failures: bench the WHOLE provider (every sibling
  // tuple shares the same quota bucket). The effective bench honors upstream
  // Retry-After so a long server-side wait is never shortened. Ranked pools
  // skip benched providers; the sweep re-admits them only when nothing else
  // remains (try-all-before-error). Short by design (default 2 min).
  if (pid && f.kind === "rate_limit") {
    const ms = providerRateLimitMs();
    if (ms > 0) {
      const until = now + Math.max(ms, Math.min(900, Number(f.cooldownSec) || 0) * 1000);
      PROVIDER_RATELIMIT_BENCH.set(pid, until);
      kv.set([PROVIDER_RATELIMIT_PREFIX, pid], { until, kind: f.kind, at: now }).catch(logErr);
    }
  }
  // Shape-invalid completions are deterministic per tuple: quarantine the
  // tuple (not the provider — siblings may be fine) after a short streak.
  if (f.kind === "wrong_shape") {
    const strikes = (SHAPE_STRIKES.get(tupleId) ?? 0) + 1;
    const qms = shapeQuarantineMs();
    if (qms <= 0) {
      SHAPE_STRIKES.delete(tupleId);
    } else if (strikes >= shapeQuarantineStrikes()) {
      TUPLE_SHAPE_QUARANTINE.set(tupleId, now + qms);
      SHAPE_STRIKES.delete(tupleId);
    } else {
      SHAPE_STRIKES.set(tupleId, strikes);
    }
  } else {
    SHAPE_STRIKES.delete(tupleId);
  }
  if (pid && f.countsTowardBreaker) {
    const state = PROVIDER_BREAKER.get(pid) || { fails: 0, openUntil: 0 };
    state.fails += 1;
    if (state.fails >= BREAKER_FAIL_THRESHOLD) {
      const wasOpen = state.openUntil > now;
      state.openUntil = now + operationalNumber("KONO_PROVIDER_BREAKER_OPEN_MS");
      state.fails = 0;
      // Transition-only + deduped: re-tripping an already-open breaker
      // across many tuples must not spam one line per provider attempt.
      if (!wasOpen) dedupeWarn(`breaker:${pid}`, `provider breaker OPEN for ${pid} (${operationalNumber("KONO_PROVIDER_BREAKER_OPEN_MS") / 1000}s) after ${BREAKER_FAIL_THRESHOLD} breaker failures; trigger tuple=${tupleId} kind=${f.kind} status=${f.status} detail=${f.detail.slice(0, 160)}`);
    }
    PROVIDER_BREAKER.set(pid, state);
  }
  const baseSec = Math.max(1, f.cooldownSec);
  const betaCost = f.kind === "rate_limit" ? 0.4 : f.kind === "bad_request" ? 0.5 : f.kind === "wrong_shape" ? 2.0 : 1.5;

  await enqueueTupleUpdate(tupleId, (r) => {
    const streak = r.failure_streak + 1;
    const backoffMultiplier = Math.min(8, Math.pow(1.5, streak - 1));
    // A Retry-After / quota cooldown must not be jittered below the server's own wait.
    const jittered = decorrelatedJitter(baseSec * 1000, Math.round(baseSec * backoffMultiplier * 1000), 900_000);
    const cooldownMs = Math.max(f.cooldownSec * 1000, jittered);
    return {
      ...r,
      ...applyIntelObservation(r, { ok: false, failureKind: f.kind, shape: shapeForFailureKind(f.kind, f.message) ?? undefined }, now),
      failure_streak: streak,
      alpha_success: Math.max(1.0, (r.alpha_success || 2.0) * 0.9),
      beta_failure: Math.min(50, (r.beta_failure || 1.0) + betaCost),
      cooldown_until: now + Math.min(900_000, cooldownMs),
      ewma_ttft_ms: f.kind === "rate_limit" ? r.ewma_ttft_ms : Math.min(18000, r.ewma_ttft_ms * 1.4),
      last_error: f.message.slice(0, 200),
    };
  }, true);
}

/** Hedge-race loser: aborted because a rival produced a correct-shape
 *  first token sooner. Scored on the intel scoreboard as latency
 *  evidence only — no failure posterior, no cooldown, no breaker. */
export async function recordHedgeLoss(tupleId: string): Promise<void> {
  const now = Date.now();
  await enqueueTupleUpdate(tupleId, (r) => ({
    ...r,
    ...applyIntelObservation(r, { ok: false, hedgeLoss: true }, now),
  }), false).catch(() => {});
}
