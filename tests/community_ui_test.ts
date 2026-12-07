/** Regression tests for community chat state, streaming, drafts and safe rendering. */
import { readUiBundle } from "./ui_src.ts";

const source = await readUiBundle("ui/community.js");
const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

function functionSource(name: string, nextName: string): string {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(`function ${nextName}(`, start);
  if (start < 0 || end <= start) throw new Error(`Unable to locate ${name} helper`);
  return source.slice(start, end);
}

Deno.test("community room validation rejects malformed, overlong, and path-like room names", () => {
  const validator = functionSource("validCommRoom", "normalizeCommMessages");
  const valid = new Function(`const COMM_ROOM_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/; ${validator}; return validCommRoom;`)() as (v: unknown) => boolean;
  for (const room of ["general", "a", "room_2", "project-chat"]) assert(valid(room), `valid room rejected: ${room}`);
  for (const room of ["", "../admin", "a/b", " space", "A_ROOM", "x".repeat(33), null, 4]) assert(!valid(room), `invalid room accepted: ${room}`);
});

Deno.test("community history sorts, filters, deduplicates, and bounds malformed API data", () => {
  const normalizer = functionSource("normalizeCommMessages", "parseCommunitySse");
  const normalize = new Function("COMM_MAX_RENDERED", `${normalizer}; return normalizeCommMessages;`)(200) as (items: unknown, room: string) => Array<{ id: string; content: string; room: string }>;
  assert(normalize(null, "general").length === 0, "null response becomes an empty history");
  assert(normalize({}, "general").length === 0, "non-array response becomes an empty history");
  const result = normalize([
    null,
    { id: "bad-content", room: "general", content: 9 },
    { id: "wrong-room", room: "other", content: "not here" },
    { id: "dup", room: "general", content: "first", createdAt: "2026-01-02T00:00:00Z" },
    { id: "dup", room: "general", content: "duplicate", createdAt: "2026-01-01T00:00:00Z" },
    { id: "newer", room: "general", content: "later", createdAt: "2026-01-03T00:00:00Z" },
  ], "general");
  assert(result.length === 2 && result[0].id === "dup" && result[1].id === "newer", `history order/dedupe: ${JSON.stringify(result)}`);
  const maximum = normalize(Array.from({ length: 250 }, (_, i) => ({ id: `m${i}`, room: "general", content: String(i), createdAt: new Date(i * 1000).toISOString() })), "general");
  assert(maximum.length === 200 && maximum[0].id === "m50" && maximum.at(-1)?.id === "m249", "only the latest 200 renderable messages are retained");
});

Deno.test("community SSE parser handles split CRLF frames, multiline data, bad events and EOF", () => {
  const parser = functionSource("parseCommunitySse", "getCommUser");
  const parse = new Function(`${parser}; return parseCommunitySse;`)() as (buffer: string, chunk: string, final?: boolean) => { buffer: string; messages: Array<{ id: string }> };
  const message = { id: "msg-1", room: "general", content: "hello" };
  const frame = `data: ${JSON.stringify({ type: "message", message })}\r\n\r\n`;
  const first = parse("", frame.slice(0, 17));
  assert(first.messages.length === 0 && first.buffer.length > 0, "partial event remains buffered");
  const second = parse(first.buffer, frame.slice(17), true);
  assert(second.messages.length === 1 && second.messages[0].id === "msg-1", "split CRLF event completes once");
  const multiline = `data: {\ndata: "type":"message",\ndata: "message":{"id":"msg-2"}}\n\n`;
  assert(parse("", multiline).messages[0]?.id === "msg-2", "multi-line data fields join before JSON decoding");
  assert(parse("", "data: not-json\n\n").messages.length === 0, "invalid event is ignored without blocking later frames");
  assert(parse("", "data: {\"type\":\"message\",\"message\":{\"id\":\"eof\"}}", true).messages[0]?.id === "eof", "unterminated final event is flushed at EOF");
});

Deno.test("community interactions preserve drafts, prevent duplicate sends, and respect the current room", () => {
  const sendStart = source.indexOf("async function sendCommMessage()");
  const sendEnd = source.indexOf('$("#comm-send-btn")', sendStart);
  const send = source.slice(sendStart, sendEnd);
  assert(send.includes("if (!input || !content || commSending) return"), "empty and duplicate submissions are blocked");
  assert(send.includes("const room = commRoom"), "request captures its destination before awaiting");
  assert(send.includes("if (room === commRoom) appendCommMessage(d.message)"), "late responses cannot appear in a different room");
  assert(send.indexOf('await req("/v1/community/messages"') < send.indexOf('input.value = ""'), "draft is cleared only after confirmed send");
  assert(send.includes("Your text is still here; retry when ready"), "failed send explains that the draft is retained");
  assert(source.includes('button.disabled = commSending || !input.value.trim()'), "send button reflects empty and in-flight states");
  assert(source.includes("e.isComposing || e.keyCode === 229"), "IME composition Enter does not accidentally send");
  assert(source.includes("store.set(\"comm_drafts\", next)"), "draft changes persist per channel");
  assert(source.includes("store.set(\"comm_room\", room)"), "selected channel persists across reload");
  assert(source.includes("if (room !== commRoom) saveCommDraft(commRoom)"), "switching rooms saves the outgoing draft");
  assert(source.includes("if (generation !== commLoadGeneration || room !== commRoom) return"), "stale history responses are ignored");
  assert(source.includes("msg.room !== commRoom"), "cross-room SSE and tab messages are rejected");
});

Deno.test("community feed has real scroll, connection, reaction, and editor states", () => {
  assert(source.includes("function commNearBottom(thread"), "feed checks whether the reader is at the bottom");
  assert(source.includes("commUnseenCount++") && source.includes("comm-jump-latest"), "new messages away from bottom are surfaced without moving the reader");
  assert(source.includes("commUnseenCount > 0 ? `${commUnseenCount} new · Latest ↓`"), "jump action communicates how many messages are waiting");
  assert(source.includes("Math.min(30_000, 1_000 * (2 ** Math.min(commRetryAttempt++, 5)))"), "stream reconnect delay backs off and has a ceiling");
  assert(source.includes("function stopCommSSE()") && source.includes("leave.community = stopCommSSE"), "leaving the view aborts live streaming and its retry timer");
  assert(source.includes('addEventListener("offline"') && source.includes('addEventListener("online"'), "network transitions update and restore live connection");
  assert(source.includes("Object.entries(msg.reactions)"), "rendered reactions use counts returned by the server");
  assert(!source.includes('data-act="add-reaction"') && !source.includes('cnt.textContent = String(Number(cnt.textContent) + 1)'), "unsupported local-only fake reactions are not presented as server state");
  assert(source.includes('button.setAttribute("aria-expanded", String(expanded))'), "long-message expansion exposes its open/closed state");
  assert(source.includes("input.setRangeText(text, start, end, \"end\")"), "composer templates replace the selection instead of always appending");
  assert(source.includes("Math.min(input.scrollHeight, 160)"), "composer grows to a usable height then scrolls internally");
  assert(source.includes("COMM_MESSAGE_LIMIT = 20_000") && source.includes("input.value = input.value.slice(0, COMM_MESSAGE_LIMIT)"), "composer length is bounded to the server's message limit");
});
