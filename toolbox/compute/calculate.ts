/** computeTools: calculate tool specification. */
import type { ToolSpec } from "../types.ts";
import { evaluate, formatNumber, statistics } from "../calc.ts";
import { isObj } from "../util.ts";

export function calculateTool(): ToolSpec {
  return {
      name: "calculate", parallelizable: true,
      kind: "compute",
      aliases: ["math", "math.evaluate", "math_evaluate", "calculator", "eval", "arithmetic", "statistics", "stats"],
      deterministic: true,
      description:
        "Exact arithmetic and statistics, no eval. Handles precedence, functions (sqrt, log, trig with rad/deg, gcd, factorial, erf, normal CDF/quantile), variables, comparisons and batched expressions; pass `values` instead to get mean/median/sd/quantiles/outliers/histogram. Use it instead of doing mental arithmetic.",
      parameters: {
        type: "object",
        properties: {
          expression: { type: "string", description: "e.g. \"(23*19)+14\", \"2^10\", \"sin(30)\"." },
          expressions: { type: "array", items: { type: "string" }, maxItems: 64, description: "Batch of expressions (max 64)." },
          variables: { type: "object", description: "Named variables referenced by the expressions." },
          angle: { type: "string", enum: ["rad", "deg"], default: "rad" },
          precision: { type: "integer", minimum: 1, maximum: 15, default: 12 },
          values: { type: "array", items: { type: "number" }, description: "Numeric series to summarise." },
          quantiles: { type: "array", items: { type: "number" }, description: "Quantiles to report, e.g. [0.5,0.95,0.99]." },
        },
        additionalProperties: false,
      },
      run: (args) => {
        if (Array.isArray(args.values)) {
          return { op: "statistics", ...statistics(args.values.map(Number), { quantiles: (args.quantiles as number[] | undefined) ?? [0.5, 0.9, 0.95, 0.99] }) };
        }
        const list = Array.isArray(args.expressions)
          ? (args.expressions as unknown[]).map(String)
          : typeof args.expression === "string" ? [args.expression] : [];
        if (list.length === 0) throw new Error("provide `expression`, `expressions` or `values`");
        if (list.length > 256) throw new Error("too many expressions (max 256)");
        const variables = isObj(args.variables)
          ? Object.fromEntries(Object.entries(args.variables).map(([k, v]) => [k.toLowerCase(), Number(v)]).filter(([, v]) => Number.isFinite(v as number))) as Record<string, number>
          : {};
        const precision = Math.max(1, Math.min(15, Number(args.precision ?? 12)));
        const results = list.map((expression) => {
          try {
            const value = formatNumber(evaluate(expression, { angle: (args.angle as "rad" | "deg") ?? "rad", variables }), precision);
            return { expression, value, ...(Number.isFinite(value) ? {} : { note: "non-finite result" }) };
          } catch (err) {
            return { expression, error: err instanceof Error ? err.message : String(err) };
          }
        });
        if (results.length === 1) return { op: "evaluate", ...results[0], expression: list[0] };
        return { op: "evaluate", count: results.length, results };
      },
    };
}
