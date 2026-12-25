// Diagnostic logging for undefined.replace-class faults: stack + context
// must reach the log, ordinary upstream failures must not, repeats dedupe.
import { errorDiagReset, formatErrorDiag, isUnexpectedError, logUnexpectedError } from "../engine/error-diag.ts";

function assert(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg);
}

Deno.test("error diag: undefined.replace fault logs stack, provider, model", () => {
  errorDiagReset();
  const lines: string[] = [];
  let err: unknown;
  try {
    (undefined as unknown as string).replace("a", "b");
  } catch (e) {
    err = e;
  }
  assert(isUnexpectedError(err), "TypeError is unexpected");
  const logged = logUnexpectedError("hedge attempt", err, {
    tier: 1, provider: "openrouter", model: "some/model", tuple: "openrouter::some/model",
  }, (m) => lines.push(m));
  assert(logged && lines.length === 1, "logged once");
  const out = lines[0];
  assert(out.includes("provider=openrouter"), "provider in diag");
  assert(out.includes("model=some/model"), "model in diag");
  assert(out.includes("reading 'replace'"), "message in diag");
  assert(/error_diag_test\.ts/.test(out), `stack frame in diag:\n${out}`);
  // Same fault again inside the window: deduped, no second dump.
  logUnexpectedError("tier exhausted", err, { tier: 1 }, (m) => lines.push(m));
  assert(lines.length === 1, "repeat deduped");
  errorDiagReset();
});

Deno.test("error diag: ordinary upstream failures stay silent", () => {
  errorDiagReset();
  const lines: string[] = [];
  assert(!isUnexpectedError(new Error("HTTP_429: rate limit")), "429 not unexpected");
  assert(!logUnexpectedError("hedge attempt", new Error("TIMEOUT_FIRST_TOKEN: 8000ms"), {}, (m) => lines.push(m)), "timeout not logged");
  assert(lines.length === 0, "nothing logged");
});

Deno.test("error diag: aggregated tier error surfaces per-tuple causes", () => {
  errorDiagReset();
  const cause = new TypeError("Cannot read properties of undefined (reading 'replace')");
  const agg = new Error("Cannot read properties of undefined (reading 'replace')");
  Object.defineProperty(agg, "tupleFailures", {
    value: [{ tupleId: "openrouter::m", providerId: "openrouter", modelId: "m", cause }],
  });
  const out = formatErrorDiag("tier exhausted", agg, { tier: 1, attempted: 3 });
  assert(out.includes("tupleFailures: 1 attempt(s)"), "tuple summary");
  assert(out.includes("tuple=openrouter::m"), "tuple id");
  assert(out.includes("attempted=3"), "context fields");
  const lines: string[] = [];
  assert(logUnexpectedError("tier exhausted", agg, {}, (m) => lines.push(m)), "agg with bad tuple logs");
  errorDiagReset();
});

Deno.test("error diag: secrets redacted, flattened text flagged stackless", () => {
  const out = formatErrorDiag("recordTupleFailure", "Cannot read properties of undefined (reading 'replace') Bearer abcdefgh12345678", { tuple: "openrouter::m" });
  assert(!out.includes("abcdefgh12345678"), "bearer redacted");
  assert(out.includes("no stack"), "stackless noted");
});

Deno.test("error diag: fetch transport faults are upstream failures, not bugs", () => {
  errorDiagReset();
  const tls = new TypeError("fetch failed", { cause: new Error("received fatal alert: BadRecordMac") });
  assert(!isUnexpectedError(tls), "TLS alert behind fetch failed is not a code bug");
  assert(!isUnexpectedError(new TypeError("error sending request for url (https://x)")), "send failure is not a bug");
  const lines: string[] = [];
  assert(!logUnexpectedError("hedge attempt", tls, {}, (m) => lines.push(m)) && lines.length === 0, "no diag dump");
  assert(isUnexpectedError(new TypeError("Cannot read properties of undefined (reading 'replace')")), "real bug still flagged");
});
