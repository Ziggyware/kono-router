/** Exact UTF-8 byte-bounded slicing for source spans and LLM context budgets. */
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export type SourceMap = Map<string, Uint8Array>;

export function toSourceMap(texts: Map<string, string>): SourceMap {
  const out: SourceMap = new Map();
  for (const [k, v] of texts) out.set(k, encoder.encode(v));
  return out;
}

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** Decodes [startByte, endByte) without ever emitting a replacement char on a clipped codepoint. */
export function sliceUtf8(buf: Uint8Array | undefined, startByte: number, endByte: number, maxBytes = Infinity): string {
  if (!buf) return "";
  const start = Math.max(0, Math.min(buf.length, startByte));
  let end = Math.max(start, Math.min(buf.length, endByte, start + maxBytes));
  // Back off at most 3 bytes if `end` lands inside a multi-byte UTF-8 sequence.
  for (let i = 0; i < 3 && end > start && end < buf.length && end < endByte; i++) {
    if ((buf[end] & 0xc0) === 0x80) end--;
    else break;
  }
  return decoder.decode(buf.subarray(start, end));
}

/** Clips markdown/text output to at most `maxBytes` UTF-8 bytes at a line boundary when possible. */
export function clipUtf8(text: string, maxBytes: number, note = "\n… [clipped to byte budget]"): string {
  const buf = encoder.encode(text);
  if (buf.length <= maxBytes) return text;
  const room = Math.max(0, maxBytes - byteLength(note));
  let cut = room;
  const nl = buf.lastIndexOf(0x0a, Math.max(0, room - 400));
  if (nl > room * 0.7) cut = nl;
  return sliceUtf8(buf, 0, cut) + note;
}
