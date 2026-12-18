/** Chat-history compression — token-budgeted context management for the router.
 *
 * A long tool-driven run re-sends the whole transcript on every round, so
 * prompt cost, TTFT and context-overflow risk all grow linearly with the
 * conversation. This module keeps the transcript inside a token budget
 * using a deterministic (zero-latency, zero-model-call) blend of techniques
 * from the context-compression literature:
 *
 *  1. BUDGETED SELECTION with a guaranteed recent working set — the newest
 *     turns (plus system prompts, the first user turn, and tool pairs) are
 *     pinned; older middle turns compete for the remaining budget.
 *  2. IMPORTANCE SCORING — each candidate is scored by recency decay, role,
 *     and landmark signals (errors/failures, code blocks, file paths, tool
 *     structure, decisions/questions), the selection-based compression idea
 *     behind LLMLingua-style methods, minus the model call so it is free.
 *  3. EXTRACTIVE ROLLING DIGEST — dropped turns collapse into one system
 *     message of chronological one-line excerpts. The digest is refreshed
 *     and re-bounded on every pass, so retained memory is O(digest budget)
 *     instead of O(history): hierarchical memory without an LLM summarizer.
 *  4. HEAD+TAIL ELISION — a single oversized message keeps its head
 *     (instructions/context) and tail (latest state/conclusion) with a
 *     labeled middle omission; both ends carry the load-bearing tokens
 *     (the "lost in the middle" effect), and the omission is honest.
 *  5. STRUCTURAL INTEGRITY — an assistant `tool_calls` message and its
 *     `tool` results form one atomic unit that is kept or dropped together,
 *     so the OpenAI tool protocol never sees an unanswered call; exact
 *     duplicate middle turns collapse to their latest occurrence.
 *
 * Fast path: a transcript already inside the budget is returned byte-for-byte
 * untouched, so ordinary chats behave exactly as before.
 */
import { operationalNumber } from "./operational-settings.ts";

export interface HistoryMessage {
  role: string;
  content: unknown;
  tool_calls?: unknown;
  tool_call_id?: string;
  name?: string;
}

export interface HistoryCompressOptions {
  /** Override the KONO_HISTORY_COMPRESS enable flag (1 = on). */
  enabled?: number;
  /** Override KONO_HISTORY_BUDGET_TOKENS — total transcript budget. */
  budgetTokens?: number;
  /** Override KONO_HISTORY_RECENT_TOKENS — verbatim recent working set. */
  recentTokens?: number;
  /** Override KONO_HISTORY_MESSAGE_TOKENS — per-message head/tail cap. */
  messageTokens?: number;
}

/** A `type`, not an `interface`, so the stats object spreads cleanly into
 *  trace-event attrs (interfaces carry no implicit index signature). */
export type HistoryCompressStats = {
  enabled: boolean;
  changed: boolean;
  before_tokens: number;
  after_tokens: number;
  before_messages: number;
  after_messages: number;
  dropped_groups: number;
  deduped_groups: number;
  elided_messages: number;
  digest_lines: number;
  /** Pinned content alone still exceeds the budget (system-heavy edge). */
  overflow: boolean;
};

/** First line of the rolling digest message; also its re-detection marker. */
export const DIGEST_HEADER = "[Conversation so far — compacted by kono-router]";
const DIGEST_NOTE =
  "Older turns are summarized here chronologically; the newest turns follow in full. These summaries are compressed context, not verbatim history.";

const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

/** Fast token estimate: ~4 chars/token for latin text, ~1 token/CJK char.
 *  Deliberately slightly conservative (over-estimates) so budgets hold. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(CJK_RE)?.length ?? 0;
  const rest = text.length - cjk;
  return Math.max(1, Math.ceil(cjk + rest / 4));
}

/** Plain text of a message content (string, text blocks, or JSON). */
export function historyTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object") {
        const b = block as { type?: unknown; text?: unknown };
        if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object") {
    try {
      return JSON.stringify(content);
    } catch {
      return "";
    }
  }
  return content === null || content === undefined ? "" : String(content);
}

/** Approximate tokens one message contributes to the upstream prompt. */
export function estimateMessageTokens(m: HistoryMessage): number {
  let tokens = estimateTokens(historyTextOf(m.content)) + 4; // role/framing overhead
  if (Array.isArray(m.tool_calls)) {
    try {
      tokens += estimateTokens(JSON.stringify(m.tool_calls));
    } catch {
      tokens += 16 * m.tool_calls.length;
    }
  }
  if (typeof m.tool_call_id === "string") tokens += estimateTokens(m.tool_call_id);
  if (typeof m.name === "string") tokens += estimateTokens(m.name);
  return tokens;
}

/** Approximate tokens for a whole transcript (system prompts included). */
export function estimateHistoryTokens(messages: Array<{ role: string; content: unknown }>): number {
  let tokens = 0;
  for (const m of messages) tokens += estimateMessageTokens(m as HistoryMessage);
  return tokens;
}

/** Head+tail elision for one oversized message; returns the kept text. */
function elideMiddle(text: string, capTokens: number): { text: string; omitted: number } {
  const est = estimateTokens(text);
  if (est <= capTokens) return { text, omitted: 0 };
  const headChars = Math.max(400, Math.floor(capTokens * 4 * 0.6));
  const tailChars = Math.max(200, Math.floor(capTokens * 4 * 0.3));
  if (text.length <= headChars + tailChars + 120) return { text, omitted: 0 };
  const head = text.slice(0, headChars);
  const tail = text.slice(text.length - tailChars);
  const omitted = Math.max(1, est - estimateTokens(head) - estimateTokens(tail));
  return {
    text: `${head}\n… [kono history compaction: ~${omitted} middle tokens omitted; re-read the source if you need them] …\n${tail}`,
    omitted,
  };
}

interface Group {
  /** Index of the group's first message in the post-digest array. */
  idx: number;
  msgs: HistoryMessage[];
  tokens: number;
  system: boolean;
}

/** Atomic units: system messages stand alone; a `tool` result joins the
 *  preceding non-system group so assistant calls and their results are
 *  kept or dropped as one block. */
function buildGroups(messages: HistoryMessage[]): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  for (const m of messages) {
    if (m.role === "system") {
      current = null;
      groups.push({ idx: groups.length, msgs: [m], tokens: estimateMessageTokens(m), system: true });
      continue;
    }
    if (m.role === "tool" && current) {
      current.msgs.push(m);
      current.tokens += estimateMessageTokens(m);
      continue;
    }
    current = { idx: groups.length, msgs: [m], tokens: estimateMessageTokens(m), system: false };
    groups.push(current);
  }
  return groups;
}

function groupText(g: Group): string {
  const parts: string[] = [];
  for (const m of g.msgs) {
    const t = historyTextOf(m.content).trim();
    if (t) parts.push(t);
  }
  return parts.join("\n");
}

function groupToolNames(g: Group): string[] {
  const names: string[] = [];
  for (const m of g.msgs) {
    if (typeof m.name === "string" && m.name) names.push(m.name);
    if (Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        const fn = (call as { function?: { name?: unknown } })?.function;
        if (fn && typeof fn.name === "string" && fn.name) names.push(fn.name);
      }
    }
  }
  return [...new Set(names)];
}

/** One chronological excerpt line for a dropped turn. */
function digestLine(g: Group): string {
  const role = g.msgs[0].role;
  const text = groupText(g).replace(/\s+/g, " ").trim();
  const names = groupToolNames(g);
  let line: string;
  if (role === "tool") line = `tool(${names[0] ?? g.msgs[0].name ?? "result"}): ${text.slice(0, 140)}`;
  else if (role === "assistant") line = `assistant: ${text.slice(0, 200)}`;
  else line = `${role}: ${text.slice(0, 240)}`;
  if (names.length && role !== "tool") line += ` [calls: ${names.slice(0, 6).join(", ")}]`;
  return line.slice(0, 320);
}

/** Selection score: recency-weighted role prior plus landmark bonuses
 *  (errors, code, file paths, tool structure, decisions/questions) and a
 *  unique-token density term — deterministic, O(chars). */
function scoreGroup(g: Group, totalGroups: number): number {
  const recency = totalGroups <= 1 ? 1 : g.idx / (totalGroups - 1);
  let score = 0.3 * recency;
  const role = g.msgs[0].role;
  score += role === "user" ? 0.3 : role === "assistant" ? 0.18 : 0.08;
  const text = groupText(g);
  const lower = text.slice(0, 8000).toLowerCase();
  if (/\b(error|failed|failure|exception|traceback|refused|blocked|denied|unable to|cannot)\b/.test(lower)) score += 0.25;
  if (text.includes("```")) score += 0.2;
  if (/[\w.-]+\.(ts|tsx|js|jsx|py|rs|go|java|json|md|css|html|sql|ya?ml)\b/.test(lower)) score += 0.15;
  if (Array.isArray(g.msgs[0].tool_calls)) score += 0.12;
  if (role === "user" && /(\?|should|must|decide|requirement|acceptance|never|always|don't)/i.test(lower)) score += 0.12;
  const words = lower.split(/\s+/).filter(Boolean);
  if (words.length > 8) {
    const unique = new Set(words).size / words.length; // repetition = low information
    score += Math.min(0.1, unique * 0.1);
  }
  if (/\d/.test(lower)) score += 0.04;
  return Math.round(Math.min(1.5, score) * 1000) / 1000;
}

function groupKey(g: Group): string {
  try {
    return JSON.stringify(g.msgs.map((m) => [m.role, typeof m.content === "string" ? m.content : "", m.name ?? "", Array.isArray(m.tool_calls) ? m.tool_calls.length : 0]));
  } catch {
    return "";
  }
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Compress `messages` in place when it exceeds the token budget; returns
 *  stats either way. Under budget (or disabled) the array is untouched. */
export function compressHistoryInPlace(
  messages: Array<{ role: string; content: unknown }>,
  opts: HistoryCompressOptions = {},
): HistoryCompressStats {
  const enabled = (opts.enabled ?? operationalNumber("KONO_HISTORY_COMPRESS")) === 1;
  const budgetTokens = opts.budgetTokens ?? operationalNumber("KONO_HISTORY_BUDGET_TOKENS");
  const recentTokens = opts.recentTokens ?? operationalNumber("KONO_HISTORY_RECENT_TOKENS");
  const messageTokens = opts.messageTokens ?? operationalNumber("KONO_HISTORY_MESSAGE_TOKENS");
  const beforeTokens = estimateHistoryTokens(messages);
  const beforeCount = messages.length;
  const stats = (changed: boolean, extra: Partial<HistoryCompressStats> = {}): HistoryCompressStats => ({
    enabled,
    changed,
    before_tokens: beforeTokens,
    after_tokens: beforeTokens,
    before_messages: beforeCount,
    after_messages: beforeCount,
    dropped_groups: 0,
    deduped_groups: 0,
    elided_messages: 0,
    digest_lines: 0,
    overflow: false,
    ...extra,
  });
  if (!enabled || beforeCount < 4 || beforeTokens <= budgetTokens) return stats(false);

  const list = messages as unknown as HistoryMessage[];

  // 1) Elide oversized messages (never the digest: its lines are the only
  //    record of already-dropped turns and must survive intact).
  let elided = 0;
  for (const m of list) {
    if (typeof m.content !== "string") continue;
    if (m.role === "system" && m.content.startsWith(DIGEST_HEADER)) continue;
    const result = elideMiddle(m.content, messageTokens);
    if (result.omitted > 0) {
      m.content = result.text;
      elided += 1;
    }
  }

  // 2) Lift the previous digest out of the transcript: its lines are
  //    re-seeded into the new digest so rolling memory is never lost.
  const oldLines: string[] = [];
  const kept: HistoryMessage[] = [];
  let oldDigest: HistoryMessage | null = null;
  for (const m of list) {
    if (m.role === "system" && typeof m.content === "string" && m.content.startsWith(DIGEST_HEADER)) {
      oldDigest = m;
      for (const line of m.content.split("\n")) if (line.startsWith("- ")) oldLines.push(line);
      continue;
    }
    kept.push(m);
  }

  const groups = buildGroups(kept);
  if (groups.length === 0) {
    // Only a digest existed; nothing left to compress.
    return stats(false, { elided_messages: elided, after_tokens: estimateHistoryTokens(messages) });
  }

  // 3) Pin: every system message, the first user turn (task anchor), and
  //    the newest turns up to the recent working-set budget.
  const pinned = new Set<number>();
  for (const g of groups) if (g.system) pinned.add(g.idx);
  const anchorIdx = groups.findIndex((g) => !g.system);
  if (anchorIdx >= 0) pinned.add(anchorIdx);
  let recentAcc = 0;
  let recentTaken = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (g.system || pinned.has(g.idx)) continue;
    if (recentTaken > 0 && recentAcc + g.tokens > recentTokens) break;
    pinned.add(g.idx);
    recentAcc += g.tokens;
    recentTaken += 1;
  }

  const candidates = groups.filter((g) => !pinned.has(g.idx));
  let pinnedTokens = 0;
  for (const g of groups) if (pinned.has(g.idx)) pinnedTokens += g.tokens;

  // 4) Collapse exact duplicate middle turns: a candidate that duplicates a
  //    pinned (verbatim) turn is dropped outright — its content is already
  //    retained — and among candidates only the latest copy survives.
  //    Earlier twins are neither selected nor re-summarized.
  const pinnedKeys = new Set<string>();
  for (const g of groups) {
    if (!pinned.has(g.idx)) continue;
    const key = groupKey(g);
    if (key && key !== "[]") pinnedKeys.add(key);
  }
  const lastByKey = new Map<string, number>();
  for (const g of candidates) {
    const key = groupKey(g);
    if (key && key !== "[]") lastByKey.set(key, g.idx);
  }
  const deduped = new Set<number>();
  for (const g of candidates) {
    const key = groupKey(g);
    if (!key || key === "[]") continue;
    if (pinnedKeys.has(key) || lastByKey.get(key) !== g.idx) deduped.add(g.idx);
  }

  // 5) Budgeted selection: score candidates, keep the best-fitting set in
  //    chronological order; the rest becomes digest material.
  const digestBudget = clampInt(budgetTokens * 0.1, 400, 4000);
  const keepLimit = Math.max(0, budgetTokens - digestBudget);
  const scored = candidates
    .filter((g) => !deduped.has(g.idx))
    .map((g) => ({ g, score: scoreGroup(g, groups.length) }))
    .sort((a, b) => b.score - a.score || b.g.idx - a.g.idx);
  const selected = new Set<number>();
  let used = pinnedTokens;
  for (const { g } of scored) {
    if (used + g.tokens <= keepLimit) {
      selected.add(g.idx);
      used += g.tokens;
    }
  }

  const dropped = candidates
    .filter((g) => !selected.has(g.idx) && !deduped.has(g.idx))
    .sort((a, b) => a.idx - b.idx);
  const newLines = dropped.map(digestLine);
  const overflow = used > keepLimit;

  // 6) Rolling digest: old lines first (oldest memory), then this pass's
  //    drops; exact-duplicate lines collapse; over budget, the OLDEST
  //    lines are shed so recent memory survives.
  let lines = [...oldLines, ...newLines];
  lines = [...new Set(lines)];
  const header = `${DIGEST_HEADER}\n${DIGEST_NOTE}`;
  const fits = (ls: string[]) => estimateTokens(`${header}\n${ls.join("\n")}`) <= digestBudget;
  while (lines.length > 0 && !fits(lines)) lines.shift();
  const digestContent = lines.length > 0 ? `${header}\n${lines.map((l) => `- ${l}`).join("\n")}` : "";

  // 7) Assemble in chronological order. The digest sits right after the
  //    anchor turn: it summarizes everything between the anchor and the
  //    retained recent window.
  const out: HistoryMessage[] = [];
  let digestPlaced = false;
  const placeDigest = () => {
    if (!digestContent || digestPlaced) return;
    // Reuse the previous digest object when its content is unchanged, so a
    // re-pass over an already-compressed transcript is a true no-op.
    if (oldDigest && typeof oldDigest.content === "string" && oldDigest.content === digestContent) out.push(oldDigest);
    else out.push({ role: "system", content: digestContent });
    digestPlaced = true;
  };
  let placedAnchor = false;
  for (const g of groups) {
    if (!pinned.has(g.idx) && !selected.has(g.idx)) continue;
    if (g.system) {
      out.push(...g.msgs);
      continue;
    }
    out.push(...g.msgs);
    // Directly after the anchor turn (the first retained non-system group
    // is always the pinned anchor).
    if (!placedAnchor && anchorIdx >= 0 && g.idx === anchorIdx) {
      placedAnchor = true;
      placeDigest();
    }
  }
  if (!digestPlaced && digestContent) out.unshift({ role: "system", content: digestContent });

  // 8) Commit only when the array actually changed; elision already
  //    mutated message contents in place, so a structurally identical
  //    result needs no splice.
  const structurallySame = out.length === list.length && out.every((m, i) => m === list[i]);
  if (!structurallySame) {
    messages.length = 0;
    for (const m of out) messages.push(m);
  }
  const changed = elided > 0 || !structurallySame;
  if (!changed) return stats(false, { overflow, after_tokens: estimateHistoryTokens(messages) });
  return stats(true, {
    after_tokens: estimateHistoryTokens(messages),
    after_messages: messages.length,
    dropped_groups: dropped.length,
    deduped_groups: deduped.size,
    elided_messages: elided,
    digest_lines: lines.length,
    overflow,
  });
}
