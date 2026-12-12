import { previewLine } from "./signals.ts";
import type { StallState, StallTurn, StallTurnOptions, StallVerdict } from "./signals.ts";

// ---------------------------------------------------------------------------
// the next turn
// ---------------------------------------------------------------------------

export function stallNudge(verdict: StallVerdict, options: StallTurnOptions = {}): string {
  const incomplete = verdict.partialArtifact || verdict.kind === "truncated";
  const parts: string[] = [
    incomplete
      ? `Your reply was cut off mid-way: it stops at "${previewLine(verdict.lastLine, 90)}".`
      : `You stopped before doing the work: your last line was "${previewLine(verdict.lastLine, 90)}".`,
    "Continue now in this reply. Do not restate the plan, do not narrate, do not ask for permission or confirmation.",
  ];
  if (verdict.kind === "deliberation") {
    parts.push(
      "Using the workspace is not a question: it is the only place this work happens. Stop weighing it, stop describing the writes — call the fs_* tools or agent_team now and do the work.",
    );
  }
  if (verdict.kind === "promise" || (incomplete && verdict.kind !== "truncated")) {
    parts.push("A sentence about what you will write next is not output.");
  }
  if (options.hasTools) {
    parts.push("Use the tools you were given to make the change now.");
  }
  if (options.wantsArtifact) {
    parts.push("Emit the complete artifact — whole file, no elisions, no TODOs, no placeholders.");
  }
  if (incomplete) {
    parts.push(
      `Resume from exactly this point, with no preamble and no repetition: …${previewLine(verdict.resumeFrom, 120)}`,
    );
  }
  return parts.join(" ");
}

/** Continuations allowed per request: KONO_STALL_ROUNDS (default 2, max 6). */
export function maxStallContinuations(requested?: unknown): number {
  const env = readEnvNumber("KONO_STALL_ROUNDS") ?? readEnvNumber("NOKEY_STALL_ROUNDS");
  const base = env === undefined ? 2 : env;
  const want = typeof requested === "number" && Number.isFinite(requested) ? requested : base;
  return Math.max(0, Math.min(6, Math.round(want)));
}

/** The artifact output budget lives in the single sampling policy
 *  (engine/sampling.ts); the stall module re-exports it so its existing
 *  importers (the stall barrel, routes/chat/setup.ts) keep working. */
export { artifactOutputTokens } from "../sampling.ts";

/** Decide whether to spend a round, and what to send. `null` = stop here. */
export function nextStallTurn(
  verdict: StallVerdict,
  state: StallState,
  options: StallTurnOptions = {},
): StallTurn | null {
  const max = Math.max(0, Math.round(options.maxContinuations ?? maxStallContinuations()));
  if (!verdict.stalled || state.continuations >= max) return null;
  const round = state.continuations + 1;
  const force = (options.allowToolForce ?? true) &&
    Boolean(options.hasTools) &&
    Boolean(options.wantsArtifact) &&
    (verdict.kind === "intent" || verdict.kind === "plan" || verdict.kind === "colon" || verdict.kind === "deliberation") &&
    round === 1;
  return {
    round,
    nudge: stallNudge(verdict, options),
    ...(force ? { toolChoice: "required" as const } : {}),
  };
}

/** One line for a trace event or a `kono` status frame. */
export function stallSummary(verdict: StallVerdict): string {
  if (!verdict.stalled) return "none";
  return `${verdict.kind}@${verdict.confidence}: ${verdict.reasons[0] ?? ""}`.slice(0, 240);
}

function readEnvNumber(name: string): number | undefined {
  const holder = globalThis as {
    Deno?: { env?: { get(key: string): string | undefined } };
    process?: { env?: Record<string, string | undefined> };
  };
  const raw = holder.Deno?.env?.get(name) ?? holder.process?.env?.[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
