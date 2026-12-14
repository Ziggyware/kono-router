/** Patch-gate resume handling, split from routes/chat/runs.ts (24 KB
 *  cohesive ceiling): pending proposals park the run with the exact
 *  card; decided-but-unconsumed proposals execute (apply) or inject
 *  the rejection exactly once on resume. */
import type { Context } from "hono";
import { executeToolCalls, toolResultContent } from "../../tools.ts";
import { toolCaps } from "../../engine/dispatch.ts";
import {
  consumePatchProposal,
  listRunPatchProposals,
  patchRejectionContent,
  publicPatchProposal,
  type PatchProposalRecord,
} from "./patch-gate.ts";

/** This owner's proposal records for a run. */
export async function ownerPatchProposals(
  runId: string,
  owner: string,
): Promise<PatchProposalRecord[]> {
  const all = await listRunPatchProposals(runId).catch(() => []);
  return all.filter((r) => r.owner === owner);
}

/** Pending (undecided, unconsumed) proposals as public cards — resume
 *  returns these with 409 patch_pending instead of auto-rejecting. */
export function pendingPatchCards(records: PatchProposalRecord[]) {
  return records
    .filter((r) => r.status === "pending" && !r.consumed)
    .map(publicPatchProposal);
}

/** Execute/inject every decided-but-unconsumed proposal exactly once
 *  (CAS consume), returning tool-result content by call id for
 *  buildResumeMessages injection against the dangling call. */
export async function settleDecidedPatches(
  c: Context,
  runId: string,
  model: string | undefined,
  records: PatchProposalRecord[],
): Promise<Map<string, { name: string; content: string }>> {
  const results = new Map<string, { name: string; content: string }>();
  for (const record of records) {
    if (record.status === "pending" || record.consumed) continue;
    const won = await consumePatchProposal(runId, record.callId).catch(() => null);
    if (!won) continue;
    if (won.status === "reject") {
      results.set(won.callId, {
        name: won.proposal.name,
        content: patchRejectionContent(won.proposal.name, won.proposal.path),
      });
      continue;
    }
    const executed = await executeToolCalls(
      [{ id: won.callId, name: won.proposal.name, arguments: won.arguments }],
      { caps: toolCaps(c, model) },
    ).catch(() => []);
    const execution = executed[0]?.execution;
    results.set(won.callId, {
      name: won.proposal.name,
      content: execution
        ? toolResultContent(execution)
        : JSON.stringify({ error: "patch execution failed on resume", code: "PATCH_EXEC_FAILED" }),
    });
  }
  return results;
}
