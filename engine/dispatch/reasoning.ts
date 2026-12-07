/**
 * Keep legacy reasoning traces except on workspace/artifact turns, where they
 * would expose the exact deliberation that must not replace tool execution.
 */
export function shouldExposeReasoning(hasToolPlane: boolean, wantsArtifact: boolean): boolean {
  return !(hasToolPlane && wantsArtifact);
}

/** Require an initial router tool when an artifact request has router-owned tools. */
export function shouldRequireInitialTool(
  hasToolPlane: boolean,
  wantsArtifact: boolean,
  clientToolNames: string[],
  requestedChoice: unknown,
): boolean {
  return hasToolPlane && wantsArtifact && clientToolNames.length === 0 && (requestedChoice === undefined || requestedChoice === null);
}

/** A completion needs visible answer text or an actionable tool call. */
export function hasUsableCompletion(content: unknown, toolCalls: unknown): boolean {
  const hasText = typeof content === "string" && content.trim().length > 0;
  const hasCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
  return hasText || hasCalls;
}

/** Error used to reject empty/reasoning-only responses and trigger failover. */
export function unusableCompletionMessage(content: unknown, toolCalls: unknown, reasoning: unknown): string | null {
  if (hasUsableCompletion(content, toolCalls)) return null;
  return typeof reasoning === "string" && reasoning.trim()
    ? "EMPTY_COMPLETION_REASONING_ONLY: upstream returned reasoning without an answer or tool call"
    : "EMPTY_COMPLETION: upstream returned neither answer text nor a tool call";
}
