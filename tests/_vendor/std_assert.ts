// Offline stand-in for jsr:@std/assert@1 — same API surface the suites
// use (assert / assertEquals / assertStringIncludes), mapped in deno.json
// so tests run without jsr.io reachability. Behaviour matches @std/assert:
// failed assertions throw AssertionError with the supplied message.
export class AssertionError extends Error {
  override name = "AssertionError";
}

export function assert(expr: unknown, msg = "Assertion failed"): asserts expr {
  if (!expr) throw new AssertionError(msg);
}

function format(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

export function assertEquals<T>(actual: T, expected: T, msg?: string): void {
  if (Object.is(actual, expected)) return;
  const a = format(actual);
  const e = format(expected);
  if (a === e && typeof actual === typeof expected) return;
  throw new AssertionError(msg ?? `Values are not equal:\n  actual:   ${a}\n  expected: ${e}`);
}

export function assertStringIncludes(actual: string, expected: string, msg?: string): void {
  assert(typeof actual === "string", "Actual must be a string");
  if (actual.includes(expected)) return;
  throw new AssertionError(msg ?? `Expected actual string to include: ${JSON.stringify(expected)}`);
}
