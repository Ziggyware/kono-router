import type { Json, ToolSpec } from "./types.ts";

/** Explicit assertions over supplied outputs; never executes user code or a model. */
export const evaluationTools: ToolSpec[] = [{
  name: "eval_cases",
  kind: "data",
  deterministic: true,
  description: "Evaluate supplied text outputs against bounded explicit checks (exact, contains, not_contains, starts_with). Does not run models or prove correctness; a pass only means the supplied assertions matched. No regex or code execution.",
  parameters: {
    type: "object", required: ["cases"], additionalProperties: false,
    properties: {
      cases: {
        type: "array", minItems: 1, maxItems: 50,
        items: { type: "object", required: ["name", "actual", "checks"], additionalProperties: false, properties: {
          name: { type: "string", minLength: 1, maxLength: 120 },
          actual: { type: "string", maxLength: 16000 },
          checks: { type: "array", minItems: 1, maxItems: 20, items: {
            type: "object", required: ["op", "expected"], additionalProperties: false,
            properties: { op: { type: "string", enum: ["exact", "contains", "not_contains", "starts_with"] }, expected: { type: "string", maxLength: 4000 } },
          } },
        } },
      },
    },
  },
  run: (args: Json) => {
    const cases = args.cases;
    if (!Array.isArray(cases) || cases.length < 1 || cases.length > 50) throw new Error("Provide 1–50 evaluation cases");
    let totalChars = 0, totalChecks = 0;
    const results = cases.map((value, index) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid case ${index + 1}`);
      const row = value as Json;
      if (typeof row.name !== "string" || !row.name.trim() || row.name.length > 120 || typeof row.actual !== "string" || row.actual.length > 16000 || !Array.isArray(row.checks) || row.checks.length < 1 || row.checks.length > 20) throw new Error(`Invalid case ${index + 1}`);
      totalChars += row.actual.length;
      const checks = row.checks.map((value, checkIndex) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid check ${checkIndex + 1} in case ${index + 1}`);
        const check = value as Json;
        if (typeof check.expected !== "string" || check.expected.length > 4000 || !["exact", "contains", "not_contains", "starts_with"].includes(String(check.op))) throw new Error(`Invalid check ${checkIndex + 1} in case ${index + 1}`);
        if (check.op !== "exact" && !check.expected) throw new Error(`Empty expected text is only valid for exact checks`);
        totalChars += check.expected.length;
        if (++totalChecks > 200 || totalChars > 200000) throw new Error("Evaluation exceeds the total input budget");
        const actual = row.actual as string, expected = check.expected;
        const passed = check.op === "exact" ? actual === expected : check.op === "contains" ? actual.includes(expected) : check.op === "not_contains" ? !actual.includes(expected) : actual.startsWith(expected);
        return { index: checkIndex + 1, op: check.op, passed };
      });
      return { name: row.name, passed: checks.every((c) => c.passed), checks };
    });
    const passed = results.filter((r) => r.passed).length;
    return { cases: results.length, passed, failed: results.length - passed, checks: totalChecks, results, limitation: "Checks cover only the supplied expectations; outputs were not independently verified." };
  },
}];
