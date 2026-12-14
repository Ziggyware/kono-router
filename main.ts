import { registerSpecificEndpoints } from "./routes/specific-endpoints.ts";
/** Kono Router HTTP application entrypoint: middleware, route registration, crons. */
import { checkRateLimit, freeTierConsume, timingSafeCompare } from "./engine/core.ts";
import { registerMeshTools } from "./engine/mesh.ts";
import { loadTextFile, runCanaryProbeOnTopCandidates, runResurrectionProbe } from "./engine/providers.ts";
import { runEvolutionCycle } from "./engine/speciation.ts";
import { registerAgentProtocols } from "./routes/agent-protocols.ts";
import { registerAgentRun } from "./routes/agent-run.ts";
import { registerModels } from "./routes/models.ts";
import { registerEnvironmentRoutes } from "./routes/environment.ts";
import { registerAdminPasswordRoutes } from "./routes/admin-password.ts";
import { verifyAdminCredentialSync, warmAdminPassword } from "./engine/admin-password.ts";
import { registerChat } from "./routes/chat.ts";
import { registerChatRuns } from "./routes/chat/runs.ts";
import { installDrainHandlers } from "./routes/chat/resume-guard.ts";
import { registerConversations } from "./routes/conversations.ts";
import { registerImages } from "./routes/images.ts";
import { registerFeedback } from "./routes/feedback.ts";
import { registerCompile } from "./routes/compile.ts";
import { registerPages } from "./routes/pages.ts";
import { registerToolsRoutes } from "./routes/tools.ts";
import { registerProviderScoreboard } from "./routes/provider-scoreboard.ts";
import { registerRagRoutes } from "./routes/rag.ts";
import { registerTraces } from "./routes/traces.ts";
import { FREE_TIER_DAILY, honoApp, kv } from "./state.ts";
import { isManifest, runKey } from "./routes/chat/checkpoint-store.ts";
import { hydrateForgedTools } from "./hydrate.ts";
import { startBackfillBootSweep } from "./toolbox/rag-backfill-boot.ts";
import { prewarmNeuralEmbed } from "./toolbox/neural-embed.ts";
import { bearerToken, isDelegationTokenFormat, validateDelegation, verifyDelegationMac } from "./engine/mesh/delegation.ts";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { bandwidthMiddleware } from "./engine/bandwidth.ts";
import { responseCacheMiddleware, setCacheFetcher } from "./engine/response-cache.ts";

// Backward-compatible re-exports (canonical homes are now leaf modules).
export * from "./types.ts";
export * from "./constants.ts";
export { hydrateL1Cache, hydrateToolSkills, hydrateLearning, learningKappa, hydrateForgedTools, hydrateImageBlocks } from "./hydrate.ts";
export { ensureCatalogSynced } from "./catalog-sync.ts";
export { loadServiceJsonRegistry, serviceJsonLoadError, serviceJsonProviders, providerModelHints } from "./engine/registry.ts";
export type { ToolRoundOutcome, ToolCallVerdict } from "./routes/chat.ts";
export { app };

registerMeshTools();

hydrateForgedTools(true).catch((e) => console.error("forged tool boot hydrate:", e));

// Redeploy survival (Packet G): auto-resume backfill jobs orphaned in
// "running" state by the previous process. Fire-and-forget and
// fail-safe — a broken job record never blocks boot.
void startBackfillBootSweep(kv);

// 60-second rule: prewarm the local embedder off the request path —
// first RAG call must not wait on a ~23 MB model download/load.
prewarmNeuralEmbed();

// Outbound-bandwidth cuts first so every response passes through:
// gzip + ETag/304 + cache headers (SSE untouched). Render Hobby
// spins services down past 5 GB/mo without a card — bytes are budget.
honoApp.use("*", bandwidthMiddleware);
honoApp.use("*", responseCacheMiddleware);
setCacheFetcher(async (req) => honoApp.fetch(req));

honoApp.use("*", cors({ origin: "*", exposeHeaders: ["traceparent", "Server-Timing", "X-Kono-Attempts", "X-Kono-Endpoints", "X-Kono-Degraded", "X-Kono-Free-Tier"] }));

const smallBodyLimit = bodyLimit({ maxSize: 512 * 1024, onError: (c) => c.json({ error: { message: "Request too large (limit: 512 KiB)." } }, 413) });

const largeBodyLimit = bodyLimit({ maxSize: 5_000_000, onError: (c) => c.json({ error: { message: "Request too large (limit: 5 MB). Reduce attachments or conversation size and try again." } }, 413) });

honoApp.use("*", (c, next) => {
  const path = c.req.path;
  const large = path === "/v1/chat/completions" || path === "/v1/tools/execute" || path === "/v1/conversations" || path.startsWith("/v1/conversations/");
  return (large ? largeBodyLimit : smallBodyLimit)(c, next);
});

/**
 * Genuine internal continuation: a resume's inner chat call carries the
 * server-minted run claim the resume endpoint just established
 * (x-kono-run-claim, never exposed to clients). It counts only when it
 * matches the claim stored in the run's checkpoint manifest — a forged
 * header pair cannot mint the exemption. Such calls are kono calling
 * itself on the owner's behalf, not new anonymous traffic.
 */
async function isGenuineInternalContinuation(c: { req: { header: (n: string) => string | undefined } }): Promise<boolean> {
  const runId = (c.req.header("x-kono-run-id") ?? "").trim();
  const claim = (c.req.header("x-kono-run-claim") ?? "").trim();
  if (!runId || !claim) return false;
  const entry = await kv.get(runKey(runId)).catch(() => null);
  return !!entry && isManifest(entry.value) && entry.value.claim === claim;
}

honoApp.use("/v1/*", async (c, next) => {
  const ip = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for")?.split(",")[0].trim() ||
    (c.env as Deno.ServeHandlerInfo<Deno.NetAddr> | undefined)?.remoteAddr?.hostname || "anon";

  const requiredKey = Deno.env.get("ROUTER_API_KEY");
  // Scoped delegation (Packet 2): a valid delegation token is an alternative
  // bearer. The MAC check proves the server minted the token (no KV row read
  // here) and admits the request as a delegated principal, with no
  // ROUTER_API_KEY needed; a forged token is a 401, like a wrong API key.
  // For chat completions the KV row is checked here too, so a revoked or
  // expired token 401s before any model or tool work runs — chat setup
  // re-checks the row to build the scoped ToolCaps.
  const delegationBearer = bearerToken(c);
  let delegated = false;
  if (delegationBearer && isDelegationTokenFormat(delegationBearer)) {
    if (!(await verifyDelegationMac(delegationBearer).catch(() => false))) {
      return c.json({ error: { message: "Unauthorized: invalid delegation token" } }, 401);
    }
    if (c.req.method === "POST" && c.req.path === "/v1/chat/completions") {
      const rowCheck = await validateDelegation(delegationBearer);
      if (!rowCheck.ok) {
        return c.json({ error: { message: `Unauthorized: delegation token ${rowCheck.reason}` } }, 401);
      }
    }
    delegated = true;
  }

  const authHeader = c.req.header("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const keyValid = !!requiredKey && !!token && timingSafeCompare(token, requiredKey);
  if (requiredKey && token && !keyValid && !delegated) {
    return c.json({ error: { message: "Unauthorized: Invalid ROUTER_API_KEY" } }, 401);
  }
  // Env ADMIN_SECRET (trimmed centrally) or the saved admin password.
  const adminValid = verifyAdminCredentialSync(c.req.header("x-admin-secret") ?? "");

  // Kono never rate-limits itself: authenticated owners (router key,
  // admin secret, valid delegation), genuine internal continuations
  // (a resume's inner call, claim-verified above) — and chat traffic
  // itself — skip both the burst bucket and the free-tier counter.
  // Chat is exempt for every caller: a 429 here can never be answered
  // by trying a different model, and the dashboard's own polling/resume
  // retries drain the shared bucket mid-conversation, surfacing a bare
  // "Rate limit exceeded" instead of a completion (reported repeatedly).
  // Upstream rate limits are handled inside dispatch by failing over to
  // another endpoint/model; abuse pressure on chat is bounded by the
  // run wall budget and the upstream sweep cost, not by a 429. Other
  // /v1 routes keep both limits. Previously the bucket ran before
  // auth, so the owner's own dashboard/resume traffic — charged twice,
  // once for the outer resume and again for its inner continuation —
  // could empty the bucket mid-run and surface "Rate limit exceeded on
  // edge isolate" (429) to the owner. Anonymous traffic elsewhere
  // keeps both limits, charged once per user action.
  const chatTraffic = c.req.method === "POST" &&
    (c.req.path === "/v1/chat/completions" || c.req.path.startsWith("/v1/chat/runs/"));
  const selfCall = delegated || keyValid || adminValid || chatTraffic || await isGenuineInternalContinuation(c);
  if (selfCall) {
    await next();
    return;
  }

  if (!checkRateLimit(ip)) {
    // Reason JSON + Retry-After, never bare: clients back off on the
    // header instead of retry-storming the edge. (Chat/resume traffic
    // never reaches here — exempt above.)
    return c.json(
      { error: { message: "Rate limit exceeded on edge isolate", code: "rate_limited", type: "burst_limit", retryable: true, retry_after_sec: 2 } },
      429,
      { "Retry-After": "2" },
    );
  }

  if (requiredKey) {
    // No key at all → free tier: 50 requests/day per IP, then a 429 that
    // explains how to go unlimited.
    const used = await freeTierConsume(ip).catch(() => 0);
    if (used > FREE_TIER_DAILY) {
      const nowMs = Date.now();
      const retryAfterSec = Math.max(60, Math.ceil((Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), new Date(nowMs).getUTCDate() + 1) - nowMs) / 1000));
      return c.json({
        error: {
          message: "Free tier exhausted: 50 requests per day without an API key. Unlimited requests are $5/month — see /pricing or contact Michael Morton at ziggyware@gmail.com or +1-979-661-2553.",
          code: "rate_limited",
          type: "free_tier_exhausted",
          retryable: true,
          retry_after_sec: retryAfterSec,
          limit: FREE_TIER_DAILY,
          pricing: "/pricing",
        },
      }, 429, { "Retry-After": String(retryAfterSec) });
    }
    c.header("X-Kono-Free-Tier", `${FREE_TIER_DAILY - used} requests left today`);
  }
  await next();
});

registerTraces();
registerAdminPasswordRoutes(honoApp);
void warmAdminPassword(); // saved-password record ready for sync guards
registerEnvironmentRoutes(honoApp);
registerSpecificEndpoints(honoApp);

registerFeedback();

registerPages();

for (const [route, file, type] of [
  ["/docs", "docs.html", "text/html; charset=utf-8"],
  ["/openapi.json", "openapi.json", "application/json"],
] as const) {
  honoApp.get(route, (c) => {
    const body = loadTextFile(file);
    if (body === null) return c.text(`${file} missing from deployment`, 404);
    return new Response(body, { headers: { "Content-Type": type, "Cache-Control": "no-cache" } });
  });
}

registerModels();

registerToolsRoutes();
registerProviderScoreboard();

registerRagRoutes();

registerCompile();

registerAgentProtocols();

registerConversations();

registerAgentRun();

registerChat();

registerChatRuns();

registerImages();

const app = Object.assign(honoApp, {
  config: {
    root: Deno.cwd(),
    basePath: "",
    mode: "production",
  },
  handler: () => honoApp.fetch,
  listen: (options?: Deno.ServeTcpOptions) => Deno.serve(options ?? {}, honoApp.fetch),
});

if (typeof Deno.cron === "function") {
  Deno.cron("canary-probe", "*/30 * * * *", async () => {
    await runCanaryProbeOnTopCandidates(4);
  });
  Deno.cron("tail-resurrection", "*/10 * * * *", async () => {
    await runResurrectionProbe(6);
  });
  Deno.cron("tool-evolution", "0 * * * *", async () => {
    await runEvolutionCycle().catch((e) => console.error("tool evolution:", e));
  });
}

if (import.meta.main) {
  // Deploy drain: SIGTERM checkpoints every in-flight run as resumable
  // before exit (routes/chat/resume-guard.ts).
  installDrainHandlers();
  // Container hosts (Render, Koyeb, Fly, …) assign the port via $PORT;
  // everywhere else the router keeps its long-standing default of 8000.
  const port = Number(Deno.env.get("PORT") ?? 8000);
  Deno.serve({ hostname: "0.0.0.0", port: Number.isFinite(port) && port > 0 ? port : 8000 }, app.fetch);
}

export default {
  fetch: app.fetch,
};
