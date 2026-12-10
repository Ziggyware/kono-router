import { isPlainObject } from "../tools-text.ts";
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

/** Decode only a real JSON container, allowing common fence/double-encoding wrappers. */
export function parseContainerString(raw: string, wanted: "array" | "object"): unknown {
  let text = raw.trim();
  const fence = text.match(/^```(?:json|jsonc|javascript|js)?\s*([\s\S]*?)```$/i);
  if (fence?.[1]) text = fence[1].trim();
  // Providers can repeatedly serialize a nested object across tool rounds.
  // Use the existing schema depth ceiling, not a separate three-wrapper cap.
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    let parsed: unknown;
    try { parsed = JSON.parse(escapeJsonControls(text)); } catch { return undefined; }
    if (wanted === "array" && Array.isArray(parsed)) return parsed;
    if (wanted === "object" && isPlainObject(parsed)) return parsed;
    if (typeof parsed !== "string") return undefined;
    text = parsed.trim();
    const nestedFence = text.match(/^```(?:json|jsonc|javascript|js)?\s*([\s\S]*?)```$/i);
    if (nestedFence?.[1]) text = nestedFence[1].trim();
  }
  return undefined;
}

