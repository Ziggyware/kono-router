import { getBytesThroughLine, store } from "../store.ts";
import type { ToolSpec } from "../types.ts";
import { bytesToBase64, normalizePath } from "../util.ts";
import { decode, manifest, readAll } from "./store.ts";

const BASE64_OUTPUT_LIMIT = 400_000;

function encodeBinary(bytes: Uint8Array) {
  const content = bytesToBase64(bytes);
  return {
    encoding: "base64",
    content: content.slice(0, BASE64_OUTPUT_LIMIT),
    truncated: content.length > BASE64_OUTPUT_LIMIT,
  };
}

export const fsReadTool: ToolSpec = {
  name: "fs_read",
  kind: "files",
  aliases: ["read_file", "cat", "open_file", "file_read"],
  timeoutMs: 20_000,
  description:
    "Read a file from the durable workspace. Supports line ranges (offset/limit) for large files and avoids loading the rest of the file when possible; reports size, line count and content hash so later patches can be verified. Binary files come back as base64.",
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
    const m = await manifest(s, path);
    if (!m) throw new Error(`no such file: ${path}`);
    const encoding = String(args.encoding ?? "auto");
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
        ["fs", "b", path],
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
      truncated: offset - 1 + slice.length < lineCount,
      content: slice.join("\n"),
    };
  },
};
