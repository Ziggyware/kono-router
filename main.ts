import { registerSpecificEndpoints } from "./routes/specific-endpoints.ts";
/** Kono Router HTTP application entrypoint: middleware, route registration, crons. */
import { timingSafeCompare } from "./engine/core.ts";
import { registerMeshTools } from "./engine/mesh.ts";
import { loadTextFile, runCanaryProbeOnTopCandidates, runResurrectionProbe } from "./engine/providers.ts";
import { runEvolutionCycle } from "./engine/speciation.ts";
import { registerAgentProtocols } from "./routes/agent-protocols.ts";
import { registerAgentRun } from "./routes/agent-run.ts";
import { registerModels } from "./routes/models.ts";
import { registerOnnxRoutes } from "./routes/onnx.ts";
import { registerAdminSettingsRoutes } from "./routes/admin-settings.ts";
import { registerAdminPasswordRoutes } from "./routes/admin-password.ts";
import { warmAdminPassword } from "./engine/admin-password.ts";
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
import { registerKeyPoolRoutes } from "./routes/key-pool.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { warmKeyPool } from "./engine/key-pool.ts";
import { registerRagRoutes } from "./routes/rag.ts";
import { registerTraces } from "./routes/traces.ts";
import { honoApp, kv } from "./state.ts";
import { hydrateForgedTools } from "./hydrate.ts";
import { startBackfillBootSweep } from "./toolbox/rag-backfill-boot.ts";
import { prewarmNeuralEmbed } from "./toolbox/neural-embed.ts";
import { prewarmOnnxFallback } from "./engine/onnx-chat.ts";
import { discoverEmbedEndpoint } from "./toolbox/embed-client.ts";
import { bearerToken, isDelegationTokenFormat, validateDelegation, verifyDelegationMac } from "./engine/mesh/delegation.ts";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { bandwidthMiddleware } from "./engine/bandwidth.ts";
import { responseCacheMiddleware, setCacheFetcher } from "./engine/response-cache.ts";
import { routerErrorMiddleware, routerErrorBody } from "./engine/router-errors.ts";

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

// Embedding engine separation: find the standalone kono-embeddings
// service (env / sibling hostname / localhost) off the request path,
// so the first RAG call already knows whether ONNX lives elsewhere.
// Discovery re-runs after cooldowns, so deploying it later is picked
// up without restarting this app.
void discoverEmbedEndpoint().catch((e) => console.warn("embed discovery boot:", e));

// Prewarm local ONNX only when explicitly opted in (KONO_EMBED_PREWARM=1);
// otherwise save 190-260 MB RSS on the 512 MB host and prefer remote/lazy load.
if (Deno.env.get("KONO_EMBED_PREWARM") === "1") {
  prewarmNeuralEmbed();
}
// Local fallback chat model: opt-in prewarm only (KONO_ONNX_PREWARM=1);
// otherwise it loads lazily on the first all-providers-failed turn.
prewarmOnnxFallback();

// Outbound-bandwidth cuts first so every response passes through:
// gzip + ETag/304 + cache headers (SSE untouched). Render Hobby
// spins services down past 5 GB/mo without a card — bytes are budget.
// Outermost: every router-generated error leaves as shaped JSON
// {code, cause, retryable, retry_after?} (engine/router-errors.ts).
honoApp.use("*", routerErrorMiddleware);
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

honoApp.use("/v1/*", async (c, next) => {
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
  // No rate limiting anywhere in kono: no burst bucket, no free-tier
  // counter. Upstream rate limits are handled inside dispatch by
  // failing over to another endpoint/model; host-edge transients are
  // ridden out by client retries. A 429 from kono itself can never be
  // answered by trying a different model and only ever surfaced as a
  // dead end to the owner.
  await next();
});

registerTraces();
registerAdminPasswordRoutes(honoApp);
void warmAdminPassword(); // saved-password record ready for sync guards
registerOnnxRoutes(honoApp);
registerAdminSettingsRoutes(honoApp);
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
registerKeyPoolRoutes();
registerAuthRoutes();
void warmKeyPool(); // Settings-added provider keys back into dispatch

registerRagRoutes();

registerCompile();

registerAgentProtocols();

registerConversations();

registerAgentRun();

registerChat();

registerChatRuns();

registerImages();

const gcFn = (globalThis as { gc?: () => void }).gc;
if (gcFn) {
  const rssGuard = setInterval(() => {
    const { rss } = Deno.memoryUsage();
    if (rss > 380 * 1024 * 1024) gcFn();
  }, 5_000);
  Deno.unrefTimer(rssGuard);
}

honoApp.notFound((c) => c.json(routerErrorBody(404, `No route for ${c.req.method} ${c.req.path}`, "not_found"), 404));
honoApp.onError((err, c) => {
  if (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return c.json(routerErrorBody(504, "Request timed out while waiting on upstream or storage", "timeout"), 504);
  }
  console.error("unhandled route error:", err);
  return c.json(routerErrorBody(500, "Router internal error — see server logs; retry, and report the call descriptor if it persists", "router_internal"), 500);
});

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
  Deno.cron("canary-probe", "0 */4 * * *", async () => {
    if (Deno.env.get("KONO_BACKGROUND_PROBES") !== "1") return;
    await runCanaryProbeOnTopCandidates(2);
  });
  Deno.cron("tail-resurrection", "0 */6 * * *", async () => {
    if (Deno.env.get("KONO_BACKGROUND_PROBES") !== "1") return;
    await runResurrectionProbe(3);
  });
  Deno.cron("tool-evolution", "0 */6 * * *", async () => {
    if (Deno.env.get("KONO_TOOL_EVOLUTION") === "0") return;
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

export default app;
