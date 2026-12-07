import { validateJson } from "../tools-schema.ts";
import type { JsonValue, SchemaIssue, ValidateOptions } from "../tools-schema.ts";
import { repairJsonText } from "../tools-text.ts";
import type { Json } from "../tools-text.ts";

// ---------------------------------------------------------------------------
// 2. MODEL-EMITTED ARGUMENT PARSING — the graded repair ladder
// ---------------------------------------------------------------------------

export type ParseStrategy = "native" | "strict" | "extract" | "repair" | "double-decode" | "salvage" | "empty";



export interface ParseArgsResult {
  ok: boolean;
  value: JsonValue;
  strategy: ParseStrategy;
  repaired: boolean;
  /** Machine-readable repair steps, e.g. ["fence", "bare-keys", "truncated"]. */
  repairs: string[];
  issues: SchemaIssue[];
  error?: string;
}



/** Strip markdown fences and surrounding prose down to the JSON candidate. */
export function extractJsonCandidate(raw: string): string {
  let text = raw.trim().replace(/^\uFEFF/, "");
  const fence = text.match(/```(?:json|jsonc|javascript|js|tool|function)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) text = fence[1].trim();
  const firstObj = text.search(/[[{]/);
  if (firstObj > 0) {
    const head = text.slice(0, firstObj);
    // Only strip prose: a leading "-" or digit means the payload IS a scalar.
    if (/[a-z]{3,}/i.test(head)) text = text.slice(firstObj);
  }
  const open = text[0];
  if (open === "{" || open === "[") {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') inString = !inString;
      else if (!inString && (ch === "{" || ch === "[")) depth++;
      else if (!inString && (ch === "}" || ch === "]")) {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end > 0 && end < text.length - 1) text = text.slice(0, end + 1);
  }
  return text.trim() || raw.trim();
}



/** Last-ditch: harvest `"key": scalar` pairs from an otherwise hopeless blob. */
function salvageScalars(text: string): Json | null {
  const re = /["']?([A-Za-z_$][\w$-]*)["']?\s*[:=]\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null|none|nan)/gi;
  const out: Json = Object.create(null);
  let found = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && found < 64) {
    const key = m[1];
    let raw = m[2].trim();
    if (raw.startsWith("'") && raw.endsWith("'")) raw = `"${raw.slice(1, -1).replace(/"/g, '\\"')}"`;
    const lower = raw.toLowerCase();
    let value: unknown;
    if (["none", "nan", "null"].includes(lower)) value = null;
    else if (lower === "true") value = true;
    else if (lower === "false") value = false;
    else if (raw.startsWith('"')) {
      try {
        value = JSON.parse(raw);
      } catch {
        value = raw.slice(1, -1);
      }
    } else value = Number(raw);
    out[key] = value as JsonValue;
    found++;
  }
  return found > 0 ? out : null;
}



/** Parse model-emitted arguments through the graded ladder, then validate. */
export function parseToolArguments(raw: unknown, schema?: unknown, options: ValidateOptions = {}): ParseArgsResult {
  const coerce = options.coerce ?? true;

  const finish = (value: unknown, strategy: ParseStrategy, repairs: string[], error?: string): ParseArgsResult => {
    const validation = validateJson(value, schema ?? true, { ...options, coerce });
    const errors = validation.issues.filter((i) => i.severity === "error").map((i) => `${i.path || "/"} ${i.message}`);
    const ok = validation.ok && error === undefined;
    const repairNotes = validation.issues.filter((i) => i.severity === "repair").map((i) => `${i.path || "/"}:${i.keyword}`);
    return {
      ok,
      value: validation.value,
      strategy,
      repaired: repairs.length > 0 || validation.repaired,
      repairs: [...new Set([...repairs, ...repairNotes])],
      issues: validation.issues,
      error: ok ? undefined : (error ?? errors.join("; ").slice(0, 400) ?? "invalid arguments"),
    };
  };

  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    // No arguments at all is fine for a zero-property tool; a schema with
    // required keys still gets to reject it precisely.
    return finish({}, "empty", []);
  }
  if (typeof raw !== "string") return finish(raw, "native", []);

  const text = raw.trim();
  try {
    const strict: unknown = JSON.parse(text);
    if (typeof strict === "string") {
      // `"{\"a\":1}"` — the whole argument object arrived as a JSON string.
      try {
        return finish(JSON.parse(strict), "double-decode", ["double-encoded"]);
      } catch {
        /* fall through with the string itself */
      }
    }
    return finish(strict, "strict", []);
  } catch {
    /* fall through the ladder */
  }

  const candidate = extractJsonCandidate(text);
  if (candidate !== text) {
    try {
      return finish(JSON.parse(candidate), "extract", ["fence-or-prose"]);
    } catch {
      /* fall through */
    }
  }

  const { text: fixed, repairs } = repairJsonText(candidate);
  if (fixed) {
    try {
      return finish(JSON.parse(fixed), "repair", repairs);
    } catch {
      /* fall through */
    }
    try {
      const once: unknown = JSON.parse(fixed);
      if (typeof once === "string") return finish(JSON.parse(once), "double-decode", [...repairs, "double-encoded"]);
    } catch {
      /* fall through */
    }
  }

  try {
    const outer: unknown = JSON.parse(text);
    if (typeof outer === "string") return finish(JSON.parse(outer), "double-decode", ["double-encoded"]);
  } catch {
    /* fall through */
  }

  const salvaged = salvageScalars(candidate || text);
  if (salvaged) return finish(salvaged, "salvage", [...repairs, "salvaged-scalars"]);

  return {
    ok: false,
    value: {},
    strategy: "repair",
    repaired: repairs.length > 0,
    repairs,
    issues: [],
    error: `unparseable tool arguments: ${text.slice(0, 160)}`,
  };
}
