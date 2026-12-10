import { operationalNumber } from "../../engine/operational-settings.ts";
/** On-demand runtime probes: app_debug and buildGate ask the connected
 *  dashboard browser to build & run the current workspace files even when its
 *  preview panel is hidden, using the same app_runner long-poll as app_test. */
import type { Store } from "../store.ts";
import type { ToolCaps } from "../types.ts";
import { runnerAlive, runnerHeartbeatFresh } from "./cases.ts";

export interface ProbeRequest { sig: string; page?: string; at: number }
export interface RuntimeReportView { sig: string; at: number }

const PROBE_KEY = ["app", "probe"];

/** Leave (or refresh) a probe request for `sig`. The newest request wins:
 *  concurrent waiters in one session all want the latest files. */
export async function requestProbe(s: Store, req: { sig: string; page?: string }): Promise<void> {
  if (!req.sig) return;
  const value: ProbeRequest = { sig: req.sig, ...(req.page ? { page: req.page.slice(0, 300) } : {}), at: Date.now() };
  await s.put(PROBE_KEY, value, operationalNumber("KONO_PROBE_RETENTION_MS"));
}

/** Hand a pending probe to the dashboard runner (test jobs take priority). */
export async function takeProbe(s: Store): Promise<ProbeRequest | null> {
  const p = await s.get<ProbeRequest>(PROBE_KEY);
  if (!p?.sig) return null;
  if (Date.now() - p.at > operationalNumber("KONO_PROBE_MAX_AGE_MS")) { await s.del(PROBE_KEY); return null; }
  await s.del(PROBE_KEY);
  return p;
}

/** Wait until the runtime report matches the current workspace sig, nudging
 *  the browser runner via the probe slot. Returns immediately when no runner is
 *  connected (never sleeps 6–15 s for a browser that isn't there). `getSig` is
 *  re-read each tick so edits landing mid-wait retarget the newest build, and a
 *  browser whose heartbeat expires mid-wait stops the wait early. */
export async function waitForRuntimeReport<T extends RuntimeReportView>(
  s: Store,
  caps: ToolCaps | undefined,
  getSig: () => Promise<string>,
  getReport: () => Promise<T | null>,
  waitMs: number,
  opts: { deadlineMs?: number; signal?: AbortSignal; minAt?: number } = {},
): Promise<T | null> {
  const minAt = opts.minAt ?? 0;
  const satisfied = (r: T | null, want: string) => Boolean(r && r.sig === want && r.at >= minAt);
  let [sig, report] = await Promise.all([getSig(), getReport()]);
  if (!sig || satisfied(report, sig) || !(await runnerAlive(s, caps))) return report;
  // Even with waitMs === 0, leave a probe request so the report lands for the next call.
  await requestProbe(s, { sig });
  if (!(waitMs > 0)) return report;
  const until = Math.min(performance.now() + waitMs, opts.deadlineMs ?? Infinity);
  let lastNudge = performance.now();
  let lastHb = lastNudge;
  while (performance.now() < until && !opts.signal?.aborted) {
    await new Promise((r) => setTimeout(r, operationalNumber("KONO_PROBE_RESULT_POLL_MS")));
    [sig, report] = await Promise.all([getSig(), getReport()]);
    if (!sig || satisfied(report, sig)) return report;
    const now = performance.now();
    if (now - lastNudge >= operationalNumber("KONO_PROBE_NUDGE_MS")) { await requestProbe(s, { sig }); lastNudge = now; }
    if (now - lastHb >= operationalNumber("KONO_PROBE_HEARTBEAT_CHECK_MS")) {
      // caps.runner is a request-start promise; only a fresh heartbeat proves
      // the tab is still around to answer.
      if (!(await runnerHeartbeatFresh(s))) break;
      lastHb = now;
    }
  }
  return report;
}
