// Chat-history compression (engine/history-compress.ts): token-budgeted
// selection, rolling extractive digest, head/tail elision, tool-pair
// atomicity, dedup, determinism and the enable setting.
import {
  DIGEST_HEADER,
  compressHistoryInPlace,
  estimateTokens,
} from "../engine/history-compress.ts";
import type { HistoryCompressOptions } from "../engine/history-compress.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
function assertEq(actual: unknown, expected: unknown, msg = ""): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg}: got ${a}, expected ${e}`);
}

type Msg = { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string; name?: string };
const sys = (content: string): Msg => ({ role: "system", content });
const user = (content: string): Msg => ({ role: "user", content });
const asst = (content: string): Msg => ({ role: "assistant", content });
const fill = (seed: string, words: number): string => `${seed} ${"filler token ".repeat(words)}`.trim();

const digestOf = (msgs: Msg[]) => msgs.filter((m) => m.role === "system" && String(m.content).startsWith(DIGEST_HEADER));

Deno.test("history compress: transcripts inside the budget are byte-for-byte untouched", () => {
  const msgs = [sys("You are a router policy."), user("hello"), asst("hi there"), user("and more")];
  const before = JSON.stringify(msgs);
  const stats = compressHistoryInPlace(msgs, { budgetTokens: 100_000 });
  assert(!stats.changed, "small transcript must not change");
  assert(stats.before_tokens > 0);
  assertEq(JSON.stringify(msgs), before, "untouched transcript");
});

Deno.test("history compress: over-budget transcript fits the budget with anchors intact", () => {
  const msgs: Msg[] = [sys("You are a router policy.")];
  msgs.push(user("FIRST TASK: build the widget and verify it."));
  for (let i = 0; i < 60; i++) {
    msgs.push(user(`question ${i}: ` + fill("", 120)));
    msgs.push(asst(`answer ${i}: ` + fill("", 120)));
  }
  msgs.push(user("FINAL: what is the status?"));
  const budget = 3000;
  const opts: HistoryCompressOptions = { budgetTokens: budget, recentTokens: 600, messageTokens: 400 };
  const stats = compressHistoryInPlace(msgs, opts);
  assert(stats.changed, "expected compression");
  assert(stats.after_tokens <= budget, `after ${stats.after_tokens} > budget ${budget}`);
  assert(stats.dropped_groups > 0, "middle turns must be dropped");
  // System prompt pinned at the front, anchor preserved verbatim, newest turn kept.
  assert(msgs[0].role === "system", "system stays first");
  assert(msgs.some((m) => m.role === "user" && m.content === "FIRST TASK: build the widget and verify it."), "anchor turn kept");
  const last = msgs[msgs.length - 1];
  assert(last.role === "user" && last.content === "FINAL: what is the status?", "newest turn kept");
  // Digest sits right after the anchor and summarizes dropped turns.
  const digests = digestOf(msgs);
  assert(digests.length === 1, `expected one digest, got ${digests.length}`);
  const di = msgs.indexOf(digests[0]);
  assert(di === 2, `digest should sit right after the anchor, got index ${di}`);
  assert(String(msgs[di - 1].content).startsWith("FIRST TASK"), "digest follows the anchor turn");
  assert(stats.digest_lines > 0, "digest carries excerpt lines");
});

Deno.test("history compress: assistant tool calls and their results stay paired", () => {
  const msgs: Msg[] = [sys("You are a router policy."), user("FIRST: use tools to compute everything.")];
  for (let i = 0; i < 40; i++) {
    msgs.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "calculate", arguments: `{"expression":"${i}*${i}"}` } }],
    });
    msgs.push({ role: "tool", tool_call_id: `call_${i}`, name: "calculate", content: `result ${i}: ${"x".repeat(400)}` });
    msgs.push(asst(`computed ${i} ` + fill("", 100)));
  }
  msgs.push(user("FINAL: give the summary."));
  const stats = compressHistoryInPlace(msgs, { budgetTokens: 2500, recentTokens: 500, messageTokens: 300 });
  assert(stats.changed, "expected compression");
  const answered = new Set<string>();
  for (const m of msgs) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls as Array<{ id: string }>) answered.add(call.id);
    }
  }
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "tool") assert(answered.has(String(m.tool_call_id)), `orphan tool result ${m.tool_call_id}`);
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls as Array<{ id: string }>) {
        const replied = msgs.slice(i + 1).some((x) => x.role === "tool" && x.tool_call_id === call.id);
        assert(replied, `assistant call ${call.id} lost its tool result`);
      }
    }
  }
  assert(msgs[msgs.length - 1].content === "FINAL: give the summary.", "newest turn kept");
});

Deno.test("history compress: oversized messages keep head and tail with a labeled omission", () => {
  const big = `HEAD_MARKER ${"lorem ipsum dolor sit amet ".repeat(4000)} TAIL_MARKER`;
  const msgs: Msg[] = [
    sys("You are a router policy."),
    user("FIRST: read this spec."),
    user(big),
    asst("ok, read it"),
    user("FINAL?"),
  ];
  const stats = compressHistoryInPlace(msgs, { budgetTokens: 2000, recentTokens: 400, messageTokens: 300 });
  assert(stats.changed, "expected compression");
  assert(stats.elided_messages === 1, `expected one elided message, got ${stats.elided_messages}`);
  const elided = msgs.find((m) => typeof m.content === "string" && m.content.includes("middle tokens omitted"));
  assert(elided, "elision marker missing");
  const text = String(elided.content);
  assert(text.startsWith("HEAD_MARKER "), "head preserved");
  assert(text.endsWith(" TAIL_MARKER"), "tail preserved");
  assert(estimateTokens(text) <= 300, `elided message is ${estimateTokens(text)} tokens`);
});

Deno.test("history compress: repeated passes keep exactly one digest with surviving memory", () => {
  const msgs: Msg[] = [sys("You are a router policy."), user("FIRST: remember the secret word: ALPHA-77.")];
  for (let i = 0; i < 40; i++) msgs.push(user(`turn ${i}: ` + fill("", 60)));
  const opts: HistoryCompressOptions = { budgetTokens: 8000, recentTokens: 1500, messageTokens: 500 };
  const first = compressHistoryInPlace(msgs, opts);
  assert(first.changed, "first pass must compress");
  const digests1 = digestOf(msgs);
  assert(digests1.length === 1, `pass 1 digest count ${digests1.length}`);
  const oldLines = String(digests1[0].content).split("\n").filter((l) => l.startsWith("- "));
  assert(oldLines.length > 0, "first digest has excerpt lines");

  for (let i = 0; i < 5; i++) msgs.push(user(`more ${i}: ` + fill("", 60)));
  const second = compressHistoryInPlace(msgs, opts);
  assert(second.changed, "second pass must run");
  const digests2 = digestOf(msgs);
  assert(digests2.length === 1, `pass 2 digest count ${digests2.length}`);
  const newContent = String(digests2[0].content);
  assert(oldLines.some((l) => newContent.includes(l)), "prior digest memory must survive re-compression");
  assert(msgs[1].content === "FIRST: remember the secret word: ALPHA-77.", "anchor survives both passes");
  assert(msgs[0].role === "system" && !String(msgs[0].content).startsWith(DIGEST_HEADER), "digest never displaces the leading system prompt");
});

Deno.test("history compress: exact duplicate middle turns collapse to the latest copy", () => {
  const dup = "Identical system reminder that repeats every round.";
  const msgs: Msg[] = [sys("policy"), user("FIRST: start")];
  for (let i = 0; i < 30; i++) {
    msgs.push(user(dup));
    msgs.push(user(`unique ${i}: ` + fill("", 80)));
  }
  msgs.push(user("FINAL?"));
  const stats = compressHistoryInPlace(msgs, { budgetTokens: 2500, recentTokens: 500, messageTokens: 500 });
  assert(stats.changed, "expected compression");
  assert(stats.deduped_groups > 0, "duplicates must be detected");
  const keptDups = msgs.filter((m) => m.role === "user" && m.content === dup);
  assert(keptDups.length <= 1, `duplicate kept ${keptDups.length} times`);
});

Deno.test("history compress: identical input compresses deterministically", () => {
  const build = (): Msg[] => {
    const msgs: Msg[] = [sys("policy"), user("FIRST: task")];
    for (let i = 0; i < 50; i++) {
      msgs.push(user(`q${i}: ` + fill("", 70)));
      msgs.push(asst(`a${i}: ` + fill("", 70)));
    }
    msgs.push(user("FINAL?"));
    return msgs;
  };
  const opts: HistoryCompressOptions = { budgetTokens: 3000, recentTokens: 600, messageTokens: 400 };
  const a = build();
  const b = build();
  compressHistoryInPlace(a, opts);
  compressHistoryInPlace(b, opts);
  assert(a.length > 4 && b.length > 4);
  assertEq(JSON.stringify(a), JSON.stringify(b), "deterministic compression");
});

Deno.test("history compress: KONO_HISTORY_COMPRESS=0 disables compaction", () => {
  const prev = Deno.env.get("KONO_HISTORY_COMPRESS");
  Deno.env.set("KONO_HISTORY_COMPRESS", "0");
  try {
    const msgs: Msg[] = [sys("policy"), user("FIRST: task")];
    for (let i = 0; i < 50; i++) msgs.push(user(`turn ${i}: ` + fill("", 80)));
    const before = JSON.stringify(msgs);
    const stats = compressHistoryInPlace(msgs);
    assert(!stats.enabled, "disabled flag must surface");
    assert(!stats.changed, "disabled must not change the transcript");
    assertEq(JSON.stringify(msgs), before, "disabled transcript untouched");
  } finally {
    if (prev === undefined) Deno.env.delete("KONO_HISTORY_COMPRESS");
    else Deno.env.set("KONO_HISTORY_COMPRESS", prev);
  }
});
