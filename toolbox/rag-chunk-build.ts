// Chat + tool chunk builders for RAG ingestion (split from
// rag-ingest.ts for the 24 KB ceiling; rag-ingest re-exports these).
import {
  buildChunkDraft,
  isRagSourced,
  validateScope,
  type RagChunk,
} from "./rag-schema.ts";

// --- secret scrub (D6) ------------------------------------------------------

const BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._\-~+/=]+/gi;
const BARE_TOKEN =
  /(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|ghu_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/g;
const SECRET_KEY_VALUE =
  /(["']?(?:api[_-]?key|apikey|password|passwd|pwd|secret|client[_-]?secret|access[_-]?key|private[_-]?key|auth(?:orization)?|token|session[_-]?id|cookie)["']?\s*[:=]\s*["']?)([^"'\s,}\]]+)(["']?)/gi;
const SECRET_KEY =
  /api[_-]?key|password|passwd|secret|token|auth|credential|private[_-]?key/i;

/** Scrub obvious secrets at index time, never storing them raw. Key NAMES
 *  are kept so the chunk stays readable; values become [REDACTED]. */
export function scrubSecrets(text: string): string {
  if (!text) return text;
  let out = text.replace(BEARER_TOKEN, "Bearer [REDACTED]");
  out = out.replace(BARE_TOKEN, "[REDACTED]");
  out = out.replace(
    SECRET_KEY_VALUE,
    (_m, prefix: string, value: string, suffix: string) => {
      if (value === "Bearer" || value === "[REDACTED]") return _m;
      return `${prefix}[REDACTED]${suffix}`;
    },
  );
  return out;
}

// --- inputs -----------------------------------------------------------------

export interface ChatMessageInput {
  role: string;
  content: unknown;
  origin?: string;
}

export interface ChatTurnInput {
  namespace: string;
  runId: string;
  ownerHash?: string;
  conversationId?: string;
  messages: ChatMessageInput[];
}

export interface ToolCallInput {
  id?: string;
  name: string;
  arguments?: unknown;
  round?: number;
}

export interface ToolResultInput {
  ok: boolean;
  text?: string;
  ms?: number;
  code?: string;
}

export interface ToolCallIngestInput {
  namespace: string;
  runId: string;
  ownerHash?: string;
  conversationId?: string;
  call: ToolCallInput;
  result: ToolResultInput;
}

/** Embedders (MiniLM ~256 tokens) only see the head of a chunk: one
 *  64 KiB tool result or long message as a single chunk is mostly
 *  unsearchable semantically. Long bodies split into overlapping
 *  pieces, each carrying its header context. */
export const MAX_CHUNK_BODY_CHARS = 1600;

export function splitChunkBody(text: string, size = MAX_CHUNK_BODY_CHARS, overlap = 160): string[] {
  if (text.length <= size) return text.trim() ? [text] : [];
  const out: string[] = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(text.length, at + size);
    if (end < text.length) {
      const cut = Math.max(text.lastIndexOf("\n\n", end), text.lastIndexOf("\n", end), text.lastIndexOf(". ", end));
      if (cut > at + size / 2) end = cut + 1;
    }
    const piece = text.slice(at, end).trim();
    if (piece) out.push(piece);
    if (end >= text.length) break;
    at = Math.max(at + 1, end - overlap);
  }
  return out.slice(0, 64);
}

// --- chat chunker -----------------------------------------------------------

/** One chunk per message, carrying prev/next neighbours, run + conversation
 *  links and the owner hash for audit. Empty messages and RAG output (loop
 *  guard) are skipped. */
export async function buildChatChunks(
  input: ChatTurnInput,
): Promise<RagChunk[]> {
  validateScope({ namespace: input.namespace });
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const kept: Array<{ index: number; role: string; content: string }> = [];
  for (const [index, m] of messages.entries()) {
    if (!m || typeof m !== "object") continue;
    const content = (m as ChatMessageInput).content;
    if (typeof content !== "string" || !content.trim()) continue;
    if (
      isRagSourced({ origin: (m as ChatMessageInput).origin, text: content })
    ) continue;
    kept.push({
      index,
      role: String((m as ChatMessageInput).role ?? "user"),
      content,
    });
  }
  const chunks: RagChunk[] = [];
  for (let i = 0; i < kept.length; i++) {
    const cur = kept[i];
    const prev = kept[i - 1];
    const next = kept[i + 1];
    const pieces = splitChunkBody(scrubSecrets(cur.content));
    for (const [piece, body] of pieces.entries()) {
    chunks.push(await buildChunkDraft({
      kind: "chat",
      namespace: input.namespace,
      ownerHash: input.ownerHash,
      text: `${cur.role}: ${body}`,
      doc: input.runId,
      source: `chat:${input.runId}`,
      ord: pieces.length > 1 ? cur.index * 100 + piece : cur.index,
      links: {
        ...(input.conversationId
          ? { conversationId: input.conversationId }
          : {}),
        runId: input.runId,
        messageId: `${input.runId}:m${cur.index}`,
        ...(prev
          ? { prevMessageId: `${input.runId}:m${prev.index}` }
          : {}),
        ...(next
          ? { nextMessageId: `${input.runId}:m${next.index}` }
          : {}),
      },
    }));
    }
  }
  return chunks;
}

// --- tool chunker -----------------------------------------------------------

/** Tool names whose results ARE RAG output — indexing them would feed the
 *  index its own output (loop guard, D5). */
const RAG_TOOL_NAMES = new Set([
  "rag_search",
  "rag_index",
  "rag_collections",
]);

/** Tool names whose arguments are never indexed verbatim (D6): any
 *  secret-shaped key or value in them is redacted, not just scrubbed. */
const SENSITIVE_TOOL_NAME =
  /api[_-]?key|secret|password|credential|token|auth/i;

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? "[REDACTED]" : redactValue(v);
    }
    return out;
  }
  if (typeof value === "string") {
    return scrubSecrets(value) === value ? value : "[REDACTED]";
  }
  return value;
}

function renderToolArgs(name: string, args: unknown): string {
  if (args === undefined) return "{}";
  try {
    return JSON.stringify(
      SENSITIVE_TOOL_NAME.test(name) ? redactValue(args) : args,
    );
  } catch {
    return String(args);
  }
}

function deriveErrorKind(
  result: ToolResultInput | undefined,
): string | undefined {
  if (!result) return undefined;
  if (typeof result.code === "string" && result.code.trim()) {
    return result.code.trim();
  }
  const text = typeof result.text === "string" ? result.text : "";
  if (/timed? ?out/i.test(text)) return "TIMEOUT";
  if (/not found/i.test(text)) return "NOT_FOUND";
  if (/unauthori[sz]ed|forbidden|permission denied/i.test(text)) {
    return "AUTH";
  }
  return undefined;
}

/** Chunks per tool call, ALWAYS with its result (D3): call name +
 *  arguments + result text + outcome. Long results split into pieces
 *  (each repeating the header) so the whole result is inside the
 *  embedder's window, not just its head. [] for RAG tools (loop guard). */
export async function buildToolChunks(
  input: ToolCallIngestInput,
): Promise<RagChunk[]> {
  validateScope({ namespace: input.namespace });
  const call = input.call;
  const result = input.result;
  if (
    !call || typeof call !== "object" || typeof call.name !== "string" ||
    !call.name
  ) return [];
  if (RAG_TOOL_NAMES.has(call.name) || call.name.startsWith("rag_")) {
    return [];
  }
  if (
    isRagSourced({
      text: typeof result?.text === "string" ? result.text : "",
    })
  ) return [];
  const name = call.name;
  const round = typeof call.round === "number" ? call.round : undefined;
  const ok = result?.ok === true;
  const ms = typeof result?.ms === "number" ? result.ms : 0;
  const errorKind = ok ? undefined : deriveErrorKind(result);
  const header = scrubSecrets(
    `tool ${name}${round !== undefined ? ` (round ${round})` : ""}\n` +
      `args: ${renderToolArgs(name, call.arguments).slice(0, 600)}\n` +
      `result (${ok ? "ok" : "failed"}, ${ms}ms${
        errorKind ? `, ${errorKind}` : ""
      }):`,
  );
  const body = scrubSecrets(
    typeof result?.text === "string" ? result.text : "",
  );
  const pieces = splitChunkBody(body, MAX_CHUNK_BODY_CHARS - header.length - 1);
  const chunks: RagChunk[] = [];
  for (const [piece, part] of (pieces.length ? pieces : [""]).entries()) {
    chunks.push(await buildChunkDraft({
      kind: "tool",
      namespace: input.namespace,
      ownerHash: input.ownerHash,
      text: part ? `${header}\n${part}` : header,
      doc: input.runId,
      source: `tool:${name}`,
      ord: pieces.length > 1 ? (round ?? 0) * 100 + piece : round ?? 0,
      links: {
        ...(input.conversationId
          ? { conversationId: input.conversationId }
          : {}),
        runId: input.runId,
        toolCallId: call.id ??
          `${input.runId}:${name}${round !== undefined ? `:r${round}` : ""}`,
      },
      meta: {
        tool: name,
        success: ok,
        durationMs: ms,
        ...(round !== undefined ? { round } : {}),
        ...(errorKind ? { errorKind } : {}),
        ...(pieces.length > 1 ? { piece, pieces: pieces.length } : {}),
      },
    }));
  }
  return chunks;
}

/** First tool chunk (compat for single-chunk callers/tests). */
export async function buildToolChunk(
  input: ToolCallIngestInput,
): Promise<RagChunk | null> {
  return (await buildToolChunks(input))[0] ?? null;
}

