import type { Json } from "../../types.ts";

/** Extract caller-owned function names from OpenAI-style or flat declarations. */
export function clientToolNamesFrom(raw: unknown[]): string[] {
  return raw.flatMap((item) => {
    const entry = (item ?? {}) as Json;
    const fn = (entry.function && typeof entry.function === "object" ? entry.function : entry) as Json;
    return typeof fn.name === "string" && fn.name ? [fn.name] : [];
  });
}
