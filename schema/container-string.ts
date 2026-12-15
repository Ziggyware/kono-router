import { isPlainObject, repairJsonText } from "../tools-text.ts";
import { MAX_DEPTH } from "./helpers.ts";

/** Escape raw control characters inside JSON strings without changing structure,
 * quotes, backslashes or source text. Never close/guess a truncated edit. */
function escapeJsonControls(text: string): string {
  let quoted = false, escaped = false, out = "";
  for (const ch of text) {
    if (escaped) { out += ch; escaped = false; continue; }
    if (quoted && ch === "\\") { out += ch; escaped = true; continue; }
    if (ch === '"') quoted = !quoted;
    out += quoted && ch.charCodeAt(0) < 0x20
      ? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}` : ch;
  }
  return out;
}

/** Repairs that change what a payload *means* rather than how it is quoted are
 * refused: inventing the closing brackets of a truncated edit, or quoting loose
 * prose into list items, would turn a malformed call into a silent write. */
const UNMEANINGFUL_REPAIRS = new Set(["truncated", "unterminated-string", "bare-word", "mismatched-bracket"]);

/** Strict JSON first; a `false`/`0`/`null` body is distinguishable from failure. */
function strictParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(escapeJsonControls(text)) };
  } catch {
    return { ok: false };
  }
}

/** The balanced `{…}`/`[…]` region starting at `start`, string-aware. Returns
 * undefined when it never closes: a truncated container is never guessed at. */
function balancedRegion(text: string, start: number): string | undefined {
  const stack: string[] = [];
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "[" || ch === "{") stack.push(ch === "[" ? "]" : "}");
    else if (ch === "]" || ch === "}") {
      if (stack.pop() !== ch) return undefined;
      if (stack.length === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

/**
 * Decode the container a model actually meant, even when it was handed over as
 * a string that is not quite JSON. Strict `JSON.parse` runs first; only then do
 * the near-JSON repairs (single quotes, bare keys, trailing commas, comments)
 * apply, and only to a balanced container that may be wrapped in prose.
 */
function repairContainer(region: string): unknown {
  const repaired = repairJsonText(region);
  if (repaired.repairs.some((r) => UNMEANINGFUL_REPAIRS.has(r))) return undefined;
  const parsed = strictParse(repaired.text);
  if (!parsed.ok) return undefined;
  return Array.isArray(parsed.value) || isPlainObject(parsed.value) ? parsed.value : undefined;
}

function parseEmbeddedContainer(text: string): unknown {
  // A payload that already opens with a container must parse as that whole
  // container: salvaging a nested object out of a malformed one would invent an
  // edit the caller never wrote. A second container after it is ambiguous for
  // the same reason — silently dropping one of two requested edits is worse
  // than refusing the call.
  if (/^[\[{]/.test(text)) {
    const region = balancedRegion(text, 0);
    if (region && !/[\[{]/.test(text.slice(region.length))) {
      const parsed = repairContainer(region);
      if (parsed !== undefined) return parsed;
    }
    return repairContainer(text);
  }
  // Prose-wrapped: the first balanced region that parses as a container wins.
  const starts: number[] = [];
  for (let i = 0; i < text.length && starts.length < 32; i++) {
    const ch = text[i];
    if (ch === "[" || ch === "{") starts.push(i);
  }
  for (const start of starts) {
    const region = balancedRegion(text, start);
    if (!region) continue;
    const parsed = repairContainer(region);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function tryParse(text: string): unknown {
  const strict = strictParse(text);
  if (strict.ok) return strict.value;
  // Without a bracket there is no container to recover; prose stays prose.
  if (!/[\[{]/.test(text)) return undefined;
  const embedded = parseEmbeddedContainer(text);
  if (embedded !== undefined) return embedded;
  return repairContainer(text);
}

const FENCE = /^```(?:json|jsonc|javascript|js)?\s*([\s\S]*?)```$/i;

/** Decode only a real JSON container, allowing common fence/double-encoding wrappers. */
export function parseContainerString(raw: string, wanted: "array" | "object"): unknown {
  let text = raw.trim();
  const fence = text.match(FENCE);
  if (fence?.[1]) text = fence[1].trim();
  // Providers can repeatedly serialize a nested object across tool rounds.
  // Use the existing schema depth ceiling, not a separate three-wrapper cap.
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const parsed = tryParse(text);
    if (wanted === "array" && Array.isArray(parsed)) return parsed;
    if (wanted === "object" && isPlainObject(parsed)) return parsed;
    if (typeof parsed !== "string" && text.length >= 2 &&
        ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
      text = text.slice(1, -1).trim();
      continue;
    }
    if (typeof parsed !== "string") return undefined;
    text = parsed.trim();
    const nestedFence = text.match(FENCE);
    if (nestedFence?.[1]) text = nestedFence[1].trim();
  }
  return undefined;
}
