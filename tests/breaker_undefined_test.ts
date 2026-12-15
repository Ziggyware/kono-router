// OpenRouter breaker path: undefined error bodies/details must classify,
// never crash on .replace/.trim/.slice of undefined.
import { classifyFailure, classifyUpstreamHttpError, unwrapUpstreamErrorBody } from "../engine/dispatch/failure.ts";
import { breakerProviderId } from "../engine/ranking.ts";

Deno.test("breaker undefined: openrouter error shapes classify without replace crash", () => {
  const f = classifyUpstreamHttpError(403, null, undefined);
  if (!f.message || f.message.includes("undefined")) throw new Error(`bad message: ${f.message}`);
  const g = classifyUpstreamHttpError(429, undefined, null);
  if (g.kind !== "rate_limit") throw new Error(`expected rate_limit, got ${g.kind}`);
  if (unwrapUpstreamErrorBody(undefined).message !== "") throw new Error("unwrap undefined");
  if (classifyFailure(undefined).message.includes("undefined")) throw new Error("classify undefined");
  if (breakerProviderId(undefined) !== "") throw new Error("breaker id undefined");
  if (breakerProviderId("openrouter::model") !== "openrouter") throw new Error("breaker id openrouter");
});
