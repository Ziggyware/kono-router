import { dedupeWarn, dedupeLogReset } from "../engine/log-dedupe.ts";

Deno.test("breaker/tier log dedupe: repeats counted, not spammed", async () => {
  dedupeLogReset();
  const lines: string[] = [];
  const log = (m: string) => lines.push(m);
  for (let i = 0; i < 50; i++) dedupeWarn("breaker:p1", "provider breaker OPEN for p1 (300s)", 30, log);
  dedupeWarn("tier-exhausted:1:rate_limit", "[race] tier 1 exhausted: 429", 30, log);
  dedupeWarn("tier-exhausted:1:rate_limit", "[race] tier 1 exhausted: 429", 30, log);
  if (lines.length !== 2) throw new Error(`expected 2 immediate lines, got ${lines.length}: ${lines}`);
  await new Promise((r) => setTimeout(r, 60));
  if (!lines.some((l) => l.includes("×50"))) throw new Error(`missing ×50 summary: ${lines}`);
  if (!lines.some((l) => l.includes("×2"))) throw new Error(`missing ×2 summary: ${lines}`);
  dedupeLogReset();
});
