import { getBytesRange, getBytesThroughLine, store } from "../store.ts";
import type { ToolSpec } from "../types.ts";
import { bytesToBase64, normalizePath } from "../util.ts";
import { decode, fileBase, manifest, precondition, readAll } from "./store.ts";

const BASE64_OUTPUT_LIMIT = 400_000;

function encodeBinary(bytes: Uint8Array) {
  const content = bytesToBase64(bytes);
  const truncated = content.length > BASE64_OUTPUT_LIMIT;
  return {
    encoding: "base64",
    content: content.slice(0, BASE64_OUTPUT_LIMIT),
    truncated,
    // Exact continuation: byte-page the raw file, never guess the rest.
    ...(truncated ? { next_byte_offset: Math.floor(BASE64_OUTPUT_LIMIT / 4) * 3, note: "base64 preview truncated; re-read with byte_offset/byte_length (encoding=base64) paging from 0 for the complete file" } : {}),
  };
}

export const fsReadTool: ToolSpec = {
  name: "fs_read", parallelizable: true,
  kind: "files",
  aliases: ["read_file", "cat", "open_file", "file_read"],
  timeoutMs: 20_000,
  description:
    "Read a file from the durable workspace. Supports bounded exact byte pages (byte_offset/byte_length) or line ranges (offset/limit) for large files and avoids loading the rest of the file when possible; reports size, line count and content hash so later patches can be verified. Binary files come back as base64.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Workspace-relative path, e.g. notes/todo.md.",
      },
      offset: {
        type: "integer",
        minimum: 1,
        default: 1,
        description: "First line to return (1-based).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 5000,
        default: 2000,
        description: "Maximum lines to return.",
      },
      byte_offset: { type: "integer", minimum: 0, description: "Zero-based raw byte offset. Selects byte paging instead of line paging. Follow next_byte_offset for exact continuation. Do not combine with offset/limit." },
      byte_length: { type: "integer", minimum: 1, maximum: 262144, description: "Maximum raw bytes per byte page (1–262144; default 16384). Requires byte_offset. UTF-8 boundary splits use base64 in auto mode; decode and concatenate bytes, not base64 strings." },
      expect_sha256: { type: "string", description: "Optional hash from the previous page; refuses a changed file before reading." },
      encoding: {
        type: "string",
        enum: ["auto", "utf8", "base64"],
        default: "auto",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  run: async (args, ctx) => {
    const s = store(ctx.caps);
    const path = normalizePath(String(args.path ?? ""));
    const current = await manifest(s, path);
    if (!current) throw new Error(`no such file: ${path}`);
    // Byte paging against the previous generation: a reader that
    // started before an edit keeps paging its immutable snapshot
    // (expect_sha256 names it) instead of failing changed-during-read.
    let m = current;
    const expect = args.expect_sha256 ? String(args.expect_sha256) : "";
    if (
      args.byte_offset !== undefined && expect && expect !== current.sha &&
      current.prevGen !== undefined && expect === current.prevGen &&
      current.prevChunks !== undefined && current.prevBytes !== undefined
    ) {
      m = { ...current, sha: current.prevGen, gen: current.prevGen || undefined,
        chunks: current.prevChunks, bytes: current.prevBytes };
    } else {
      precondition(path, args.expect_sha256, current);
    }
    const encoding = String(args.encoding ?? "auto");
    if (args.byte_length !== undefined && args.byte_offset === undefined) throw new Error("byte_length requires byte_offset");
    if (args.byte_offset !== undefined) {
      if (Number(args.offset ?? 1) !== 1 || Number(args.limit ?? 2000) !== 2000) throw new Error("choose byte_offset/byte_length or offset/limit, not both");
      const start = Number(args.byte_offset), length = Number(args.byte_length ?? 16384);
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1 || length > 262144) throw new Error("invalid byte range");
      const end = Math.min(m.bytes, start + length);
      const bytes = await getBytesRange(s, fileBase(m), m.chunks, Math.min(start, m.bytes), Math.max(Math.min(start, m.bytes), end));
      if (bytes.length !== Math.max(0, end - start)) throw new Error("file changed during read; restart paging with a fresh hash");
      let content: string, outputEncoding = encoding;
      if (encoding === "base64" || encoding === "auto" && m.binary) { content = bytesToBase64(bytes); outputEncoding = "base64"; }
      else {
        try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); outputEncoding = "utf8"; }
        catch {
          if (encoding === "utf8") throw new Error("byte page splits a UTF-8 character or contains invalid UTF-8; use encoding=base64 or align byte boundaries");
          content = bytesToBase64(bytes); outputEncoding = "base64";
        }
      }
      return { path, bytes: m.bytes, sha256: m.sha, binary: m.binary, mtime: new Date(m.mtime).toISOString(), mime: m.mime, encoding: outputEncoding, content,
        start_byte: Math.min(start, m.bytes), end_byte: Math.max(Math.min(start, m.bytes), end),
        next_byte_offset: end < m.bytes ? end : null, truncated: end < m.bytes, range_bytes: bytes.length };
    }
    if (encoding === "base64" || (encoding === "auto" && m.binary)) {
      const bytes = await readAll(s, m);
      return {
        path,
        bytes: m.bytes,
        mime: m.mime,
        binary: true,
        sha256: m.sha,
        ...encodeBinary(bytes),
      };
    }
    const offset = Math.max(1, Number(args.offset ?? 1));
    const limit = Math.max(1, Math.min(5000, Number(args.limit ?? 2000)));
    const endLine = Math.min(m.lines, offset + limit - 1);
    let bytes: Uint8Array;
    if (m.binary) {
      bytes = await readAll(s, m);
    } else if (offset > m.lines) {
      bytes = new Uint8Array();
    } else if (endLine < m.lines) {
      bytes = await getBytesThroughLine(
        s,
        fileBase(m),
        m.chunks,
        endLine,
      );
    } else {
      bytes = await readAll(s, m);
    }
    const decoded = decode(bytes);
    if (encoding === "auto" && decoded.binary) {
      const full = bytes.length === m.bytes ? bytes : await readAll(s, m);
      return {
        path,
        bytes: m.bytes,
        mime: m.mime,
        binary: true,
        sha256: m.sha,
        ...encodeBinary(full),
      };
    }
    const lines = decoded.text.split("\n");
    const lineCount = m.binary ? lines.length : m.lines;
    const slice = offset > lineCount
      ? []
      : lines.slice(offset - 1, offset - 1 + limit);
    return {
      path,
      mime: m.mime,
      bytes: m.bytes,
      lines: lineCount,
      start_line: offset,
      end_line: Math.min(lineCount, offset + slice.length - 1),
      sha256: m.sha,
      mtime: new Date(m.mtime).toISOString(),
      next_offset: offset - 1 + slice.length < lineCount ? offset + slice.length : null,
      truncated: offset - 1 + slice.length < lineCount,
      content: slice.join("\n"),
    };
  },
};
