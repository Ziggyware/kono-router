/** Per-turn token estimate for chat completions (visibility-and-control packet).
 *
 * Token usage is NOT recorded per turn anywhere in the chat path today:
 * upstream SSE `usage` chunks are dropped by extractJsonDelta, and the only
 * usage records in the repo live in host/execute/plan.ts ledgers. So the
 * estimate is built from real measured characters — the same chars/4 rule
 * the learning path already uses (`Math.ceil(chars / 4)` in
 * routes/chat/stream.ts and buffered.ts) — and labelled estimated.
 *
 * When an upstream actually sends `usage` in a chunk, that side's real
 * numbers replace the estimate (see Delta.usage in types.ts). There is no
 * price table anywhere in the repo — mesh catalog rows carry no pricing —
 * so cost is honestly "unknown", never invented. */

export const CHARS_PER_TOKEN = 4;

/** Estimated tokens for a character count, same rule as the learning path. */
export function estimateTokens(chars: number): number {
  return Math.max(0, Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN));
}

/** Serialized size of the request messages the model actually saw. */
export function promptChars(messages: unknown[]): number {
  return JSON.stringify(messages ?? []).length;
}

export interface ProviderUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

export interface TurnUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** True when any side is a char-based estimate rather than provider data. */
  estimated: boolean;
  /** "provider" when both sides came from the upstream, "mixed" for one side, "estimate" for neither. */
  source: "provider" | "mixed" | "estimate";
  /** No price source exists in-repo; cost is unknown until one is wired. */
  cost: "unknown";
}

/** Per-turn usage: provider numbers where present, char estimates elsewhere. */
export function turnUsage(input: {
  promptChars: number;
  completionChars: number;
  reasoningChars?: number;
  providerUsage?: ProviderUsage | null;
}): TurnUsage {
  const providerPrompt = typeof input.providerUsage?.prompt_tokens === "number" && input.providerUsage.prompt_tokens >= 0
    ? Math.floor(input.providerUsage.prompt_tokens)
    : null;
  const providerCompletion = typeof input.providerUsage?.completion_tokens === "number" && input.providerUsage.completion_tokens >= 0
    ? Math.floor(input.providerUsage.completion_tokens)
    : null;
  const prompt_tokens = providerPrompt ?? estimateTokens(input.promptChars);
  const completion_tokens = providerCompletion ?? estimateTokens(input.completionChars + (input.reasoningChars ?? 0));
  const source = providerPrompt !== null && providerCompletion !== null
    ? "provider"
    : providerPrompt !== null || providerCompletion !== null
    ? "mixed"
    : "estimate";
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens: prompt_tokens + completion_tokens,
    estimated: source !== "provider",
    source,
    cost: "unknown",
  };
}

/** Accumulates one turn's usage across generations: each generation bills
 *  its prompt once (every tool round re-sends history upstream); completion
 *  and reasoning chars accumulate across rounds. Provider usage, when an
 *  upstream sends it, replaces the estimate for that side. */
export class TurnUsageTracker {
  private prompt = 0;
  private completion = 0;
  private reasoning = 0;
  private provider: ProviderUsage | null = null;

  /** Bill this generation's prompt (the request messages the model saw). */
  addPrompt(messages: unknown[]): void {
    this.prompt += promptChars(messages);
  }

  /** Add streamed delta chars (streaming path: one SSE delta at a time). */
  addDelta(d: { content?: string | null; reasoning?: string | null; usage?: ProviderUsage | null }): void {
    if (d.usage) this.provider = d.usage;
    this.completion += d.content?.length ?? 0;
    this.reasoning += d.reasoning?.length ?? 0;
  }

  /** Add one completed buffered generation. */
  addResult(res: { content: string; reasoningContent?: string | null; providerUsage?: ProviderUsage | null }): void {
    if (res.providerUsage) this.provider = res.providerUsage;
    this.completion += res.content.length;
    this.reasoning += res.reasoningContent?.length ?? 0;
  }

  final(): TurnUsage {
    return turnUsage({ promptChars: this.prompt, completionChars: this.completion, reasoningChars: this.reasoning, providerUsage: this.provider });
  }
}
