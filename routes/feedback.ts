import { operationalNumber } from "../engine/operational-settings.ts";
import { gradeReward, failureSignature } from "../learning.ts";
import { honoApp, kv, LEARN_DECISION_PREFIX } from "../state.ts";
import type { Json, StoredDecision, PendingDecision } from "../types.ts";
import { recordLearningReward, writeLesson } from "../engine/learning.ts";
import { logErr } from "../util.ts";

export const FEEDBACK_TTL_MS = 24 * 3_600_000;

export const FEEDBACK_VALUES: Record<string, { value: number; weight: number; kind: string }> = {
  thumbs_up: { value: 1, weight: 1.5, kind: "feedback" },
  thumbs_down: { value: 0, weight: 1.5, kind: "feedback" },
  regenerate: { value: 0.15, weight: 0.6, kind: "implicit" },
  edit: { value: 0.25, weight: 0.6, kind: "implicit" },
  abandon: { value: 0.1, weight: 0.5, kind: "implicit" },
};

export function registerFeedback() {

  honoApp.post("/v1/feedback", async (c) => {
    const input: unknown = await c.req.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return c.json({ error: { message: "Expected a JSON object" } }, 400);
    }
    const body = input as Json;
    const traceId = typeof body.trace_id === "string" ? body.trace_id : "";
    const signalName = typeof body.signal === "string" ? body.signal : "";
    const spec = Object.hasOwn(FEEDBACK_VALUES, signalName) ? FEEDBACK_VALUES[signalName] : undefined;
    if (!traceId || !spec) {
      return c.json({ error: { message: "expected { trace_id, signal: thumbs_up|thumbs_down|regenerate|edit|abandon }" } }, 400);
    }
    const entry = await kv.get<StoredDecision>([LEARN_DECISION_PREFIX, traceId]);
    const d = entry.value;
    if (!d) return c.json({ error: { message: "no decision recorded for that trace id" } }, 404);
    if (Date.now() - d.ts > operationalNumber("KONO_FEEDBACK_MAX_AGE_MS")) {
      return c.json({ applied: false, reason: "feedback window expired", trace_id: traceId });
    }
    if (d.feedbackApplied) {
      return c.json({ applied: false, reason: "feedback already applied", trace_id: traceId });
    }
    // The grade's source is fixed server-side ("user"): a caller cannot dress
    // a self-grade up as feedback, and the arm under test can never be the
    // source of its own reward.
    const graded = gradeReward(
      [{ kind: spec.kind, value: spec.value, weight: spec.weight, source: "user" }],
      { tupleId: d.tupleId, armId: d.action },
    );
    if (!graded) return c.json({ applied: false, reason: "signal rejected", trace_id: traceId });
    const pending: PendingDecision = {
      traceId: d.traceId,
      ts: d.ts,
      taskClass: d.taskClass,
      tupleId: d.tupleId,
      armId: d.action,
      tenant: d.tenant,
      armPropensity: d.armPropensity,
      tuplePropensity: d.tuplePropensity,
      tokens: d.tokens ?? 0,
      extraTokens: d.extraTokens ?? 0,
      expectedReward: d.expectedReward ?? 0.5,
      computeMode: d.computeMode,
      lessonIds: d.lessonIds,
    };
    await recordLearningReward(pending, graded);
    if (signalName === "thumbs_down") {
      writeLesson(d.taskClass, failureSignature("feedback", "thumbs_down")).catch(logErr);
    }
    await kv.set([LEARN_DECISION_PREFIX, traceId], { ...d, reward: graded.reward, feedbackApplied: true }, { expireIn: operationalNumber("KONO_DECISION_RETENTION_MS") }).catch(logErr);
    return c.json({ applied: true, trace_id: traceId, reward: graded.reward, task_class: d.taskClass, tuple: d.tupleId, arm: d.action });
  });

}
