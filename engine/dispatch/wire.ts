export const POISON_REGEX =
  /rate limit exceeded|too many requests|cloudflare ray id|just a moment\.\.\.|api key is required|insufficient_quota|error code: 1020|visit https:\/\/|upgrade your plan|free tier limit|model is overloaded|service unavailable|provider returned error|access denied|captcha|bad gateway|upstream connect error|service temporarily unavailable|enable javascript|origin (?:is|not) allowed/i;





export function computeShannonEntropy(str: string): number {
  const len = str.length;
  if (len === 0) return 0;
  const freq = new Map<string, number>();
  for (let i = 0; i < len; i++) {
    const ch = str[i];
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}





export type WireBlobKind = "http_headers" | "html_document";

// Document-start tag openers: a line that is exactly one of these tags
// (complete or partial) leaves it undecided whether the stream is an HTML
// page, so the tail holds the chunk until the next bytes prove it is prose
// or a page. A lone complete tag followed by prose on later lines is a
// legal snippet, not a page — it is released, not rejected.
const DOC_START_OPENERS = [
  "!doctype", "html", "/html", "head", "/head", "body", "/body",
  "?xml", "meta", "title", "link", "style", "script", "base",
  "header", "nav", "main", "footer", "form", "iframe",
];

/**
 * True when `line` (one line, trailing newline stripped) is an unresolved
 * document-start tag: the whole line is one complete tag with no following
 * content yet (`<!DOCTYPE html>`, `<html lang="en">`, `<meta charset="utf-8">`)
 * or a proper prefix of one (`<`, `<!D`, `<ht`, `<html` without `>` yet), or
 * the segment from the last `<` in the line is such a tag and the line
 * already holds a document-start opener (a single-line page trickling in:
 * `<!DOCTYPE html><`, `<!DOCTYPE html><html`). A trickling HTML dump spends
 * its first bytes in this state, so the tail holds the chunk instead of
 * yielding a tag the next bytes prove is a page.
 */
export function isUnresolvedDocStartLine(line: string): boolean {
  const t = line.replace(/^\uFEFF/, "");
  if (/^ {0,3}<(?:!doctype\b[^>]*>?|\/?(?:html|head|body|meta|title|link|style|script|base|header|footer|form|iframe)\b[^>]*)$/i.test(t)) return true;
  const partial = /^ {0,3}<([a-z!\/?]{0,8})$/i.exec(t);
  if (partial) {
    const frag = partial[1].toLowerCase();
    if (frag === "") return true; // bare `<` at a line start
    if (DOC_START_OPENERS.some((op) => op.startsWith(frag) && op.length > frag.length)) return true;
  }
  // Mid-line: the segment from the last `<` is a tag-so-far (partial, or a
  // complete tag with nothing after it) and the line already holds a
  // document-start opener, or the segment itself is one.
  const lt = t.lastIndexOf("<");
  if (lt > 0) {
    const seg = t.slice(lt);
    const tagSoFar = /^<\/?[a-z!\/?][^>\n]{0,80}$/i.test(seg) || /^<\/?[a-z!\/?][^>\n]*>$/i.test(seg);
    if (tagSoFar) {
      const name = /^<\/?([a-z!][a-z0-9]*)/i.exec(seg)?.[1]?.toLowerCase();
      const segIsOpener = name !== undefined &&
        (DOC_START_OPENERS.includes(name) || DOC_START_OPENERS.includes(`/${name}`) || name === "!doctype" || name === "?xml");
      const beforeHasOpener = /<!doctype\b|<\/?(?:html|head|body)\b|<\?xml\b|<(?:meta|title|link|style|script|base|header|nav|main|footer|form|iframe)\b/i.test(t.slice(0, lt));
      if (segIsOpener || beforeHasOpener) return true;
    }
  }
  return false;
}

/**
 * True when the buffered stream prefix could still become an HTML document
 * or a raw HTTP block with more bytes: a partial document-start tag, a
 * complete opener followed only by whitespace (and possibly a partial next
 * tag), a single structural tag with nothing after it yet, or a partial
 * HTTP status line. The first-chunk sniff holds the buffer while this is
 * true instead of deciding the body is plain text and yielding a doctype
 * line the next chunk turns into a page.
 */
export function isUndecidedWirePrefix(text: string): boolean {
  const head = text.replace(/^\uFEFF/, "").trimStart();
  if (!head) return true;
  const lower = head.toLowerCase();
  const openers = ["<!doctype", "<html", "</html>", "<head", "</head>", "<body", "</body>", "<?xml"];
  for (const op of openers) {
    if (lower.length < op.length && op.startsWith(lower)) return true;
    if (lower.startsWith(op)) {
      const rest = head.slice(op.length);
      if (/^\s*$/.test(rest)) return true;
      if (/^\s*<[a-z!\/?]{0,8}$/i.test(rest)) return true;
      return false;
    }
  }
  // A single head-only structural tag with nothing after it yet.
  if (/^ {0,3}<\/?(?:meta|title|link|style|script|base|header|nav|main|footer|form|iframe)\b[^>]*>?[\s]*$/i.test(head)) return true;
  const partial = /^ {0,3}<([a-z!\/?]{0,8})$/i.exec(head);
  if (partial) {
    const frag = partial[1].toLowerCase();
    if (frag === "") return true;
    if (DOC_START_OPENERS.some((op) => op.startsWith(frag) && op.length > frag.length)) return true;
  }
  // Partial HTTP status line: a prefix of `HTTP/1.1 200`, or a status line
  // with no newline yet. Once a newline arrives detectWireBlob decides.
  if (!head.includes("\n")) {
    if (lower.length < "http/1.1 200".length && "http/1.1 200".startsWith(lower)) return true;
    if (/^http\/\d(?:\.\d)?[ \t]+\d{0,3}[^a-z\n]*$/i.test(head)) return true;
  }
  return false;
}

// Removes fenced code blocks (``` / ~~~, including an unterminated trailing
// fence while streaming) and inline code spans so legitimate HTML/HTTP examples
// never trip the wire-pollution guard.
export function stripCodeForWireCheck(text: string): string {
  let out = "";
  let fence: string | null = null;
  let indented = false;
  let prevBlank = true;
  for (const line of text.split("\n")) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(line)) fence = null;
      out += "\n";
      prevBlank = true;
      continue;
    }
    if (m) { fence = m[1]; out += "\n"; prevBlank = true; indented = false; continue; }
    if (!line.trim()) { out += "\n"; prevBlank = true; continue; }
    // CommonMark indented code: 4+ spaces (or a tab) when not interrupting a paragraph.
    if (/^(?: {4}|\t)/.test(line) && (prevBlank || indented)) {
      indented = true;
      prevBlank = false;
      out += "\n";
      continue;
    }
    indented = false;
    prevBlank = false;
    out += line.replace(/`+[^`\n]*`+/g, " ") + "\n";
  }
  return out;
}

/** True when the (code-stripped) text runs two document tags adjacent with
 *  only whitespace between — a single-line page. The first tag must not sit
 *  at a line start indented by 4+ spaces (CommonMark indented code). */
function hasPageAdjacency(prose: string): boolean {
  const patterns = [
    /<!doctype[^>]*>[ \t]*<html\b/i,
    /<html\b[^>]*>[ \t]*<head\b/i,
    /<head\b[^>]*>[ \t]*<(?:title|meta|link|style|base)\b/i,
    /<\/head\s*>[ \t]*<body\b/i,
  ];
  for (const re of patterns) {
    for (const m of prose.matchAll(new RegExp(re.source, `${re.flags}g`))) {
      const at = m.index ?? 0;
      const lineStart = prose.lastIndexOf("\n", at - 1) + 1;
      // A line indented by 4+ spaces is CommonMark indented code, not a
      // page — skip every adjacency on such a line, even a later tag.
      if (/^ {4}/.test(prose.slice(lineStart))) continue;
      return true;
    }
  }
  return false;
}

/** True when `text` OPENS with an HTML document or raw HTTP block — the
 *  first-chunk sniff. Unlike detectWireBlob, every rule here is anchored
 *  at the start of the text: a page dumped mid-stream (after valid prose
 *  or inside an SSE envelope) must NOT fire here, it is the tail's job.
 *  A single-line page opening with `<html><head>` or `<head><title>` (no
 *  doctype) is caught by the start-anchored adjacency at the end. */
export function startsWithWireBlob(text: string): WireBlobKind | null {
  if (!text) return null;
  const prose = stripCodeForWireCheck(text.length > 4096 ? text.slice(0, 4096) : text).replace(/^\uFEFF/, "");
  const head = prose.trimStart();
  if (/^HTTP\/\d(?:\.\d)?[ \t]+\d{3}\b/.test(head) && /\r?\n(?:[A-Za-z][A-Za-z0-9-]{1,60}[ \t]*:|\r?\n|HTTP\/\d)/.test(head)) {
    return "http_headers";
  }
  const headerBlock = /^(?:[A-Za-z][A-Za-z0-9-]{1,60}[ \t]*:[^\n]*\r?\n){2,}\r?\n/.exec(head);
  if (headerBlock && (headerBlock[0].includes("\r\n") ||
    /^(?:server|date|content-length|transfer-encoding|connection|cf-ray|cf-cache-status|set-cookie|via|x-powered-by|x-cache|strict-transport-security)\s*:/im.test(headerBlock[0]))) {
    return "http_headers";
  }
  if (/^ {0,3}<\/?html\b[\s/>]/i.test(prose) || /^ {0,3}<\/html\s*>/i.test(prose)) return "html_document";
  if (/^ {0,3}<\?xml\b[^?]*\?>\s*<(?:html|svg)\b/i.test(prose)) return "html_document";
  if (/^ {0,3}<!doctype[^>]*>[ \t]*(?:\r?\n {0,3})*<[a-z!]/i.test(prose)) return "html_document";
  if (/^ {0,3}<\/?head\b[\s/>][^\n]*(?:<|$)/i.test(prose) && (/<\/head\s*>/i.test(prose) || /^ {0,3}<(?:meta|title|link|style|base)\b/i.test(prose))) {
    return "html_document";
  }
  if (/^ {0,3}<\/?body\b[\s/>]/i.test(prose) && (/<\/body\s*>/i.test(prose) || /^ {0,3}<(?:header|nav|main|div|h[1-6]|p|form|script)\b/i.test(prose))) {
    return "html_document";
  }
  if (head.startsWith("<") && (prose.match(/^ {0,3}<(?:meta|title|link|style|script|base|header|nav|main|footer|form|iframe)\b[\s/>]/gim)?.length ?? 0) >= 2) {
    return "html_document";
  }
  // Single-line page opening with no doctype: `<html><head>`, `<head><title>`.
  if (/^ {0,3}<html\b[^>]*>[ \t]*<head\b/i.test(prose)) return "html_document";
  if (/^ {0,3}<head\b[^>]*>[ \t]*<(?:title|meta|link|style|base)\b/i.test(prose)) return "html_document";
  return null;
}

/** Detects raw HTTP response headers or an HTML document/page outside code —
 *  proxy/relay wire pollution, never model prose. Plain-text upstreams, single-
 *  line tag/header snippets, indented code, and fenced code all stay valid. */
export function detectWireBlob(text: string): WireBlobKind | null {
  if (!text) return null;
  const sample = text.length > 16384 ? text.slice(0, 8192) + "\n" + text.slice(-8192) : text;
  const prose = stripCodeForWireCheck(sample).replace(/^\uFEFF/, "");
  const head = prose.trimStart();
  // Status line + header fields or header/body separator: a relay passing raw
  // HTTP wire output through as the response body.
  if (/^HTTP\/\d(?:\.\d)?[ \t]+\d{3}\b/.test(head) && /\r?\n(?:[A-Za-z][A-Za-z0-9-]{1,60}[ \t]*:|\r?\n|HTTP\/\d)/.test(head)) {
    return "http_headers";
  }
  // Header block without a status line: require CRLF wire endings or transport
  // headers so an answer showing `Authorization:` + `Content-Type:` stays valid.
  const headerBlock = /^(?:[A-Za-z][A-Za-z0-9-]{1,60}[ \t]*:[^\n]*\r?\n){2,}\r?\n/.exec(head);
  if (headerBlock && (headerBlock[0].includes("\r\n") ||
    /^(?:server|date|content-length|transfer-encoding|connection|cf-ray|cf-cache-status|set-cookie|via|x-powered-by|x-cache|strict-transport-security)\s*:/im.test(headerBlock[0]))) {
    return "http_headers";
  }
  // HTML document structure at block start (CommonMark: <=3 leading spaces;
  // 4+ spaces is an indented code block and stays legal).
  if (/^ {0,3}<\/?html\b[\s/>]/im.test(prose) || /^ {0,3}<\/html\s*>/im.test(prose)) return "html_document";
  if (/^ {0,3}<\?xml\b[^?]*\?>\s*<(?:html|svg)\b/i.test(prose)) return "html_document";
  if (/^ {0,3}<!doctype[^>]*>[ \t]*(?:\r?\n {0,3})*<[a-z!]/i.test(prose)) return "html_document";
  if (/^ {0,3}<\/?head\b[\s/>][^\n]*(?:<|$)/im.test(prose) && (/<\/head\s*>/i.test(prose) || /^ {0,3}<(?:meta|title|link|style|base)\b/im.test(prose))) {
    return "html_document";
  }
  if (/^ {0,3}<\/?body\b[\s/>]/im.test(prose) && (/<\/body\s*>/i.test(prose) || /^ {0,3}<(?:header|nav|main|div|h[1-6]|p|form|script)\b/im.test(prose))) {
    return "html_document";
  }
  // Single-line page: two document tags adjacent with only whitespace
  // between, so no tag ever sits at a line start. A real page always runs
  // doctype<html<head or </head><body in sequence; prose never runs two
  // document tags together. (Fenced code is stripped above, so an HTML
  // example inside a code block stays legal; a first tag at a line start
  // indented by 4+ spaces is CommonMark indented code, not a page.)
  if (hasPageAdjacency(prose)) return "html_document";
  // Head-only proxy page (e.g. `<meta ...>\n<title>...</title>\n<style>...`).
  if (head.startsWith("<") && (prose.match(/^ {0,3}<(?:meta|title|link|style|script|base|header|nav|main|footer|form|iframe)\b[\s/>]/gim)?.length ?? 0) >= 2) {
    return "html_document";
  }
  return null;
}

/** Strips embedded HTML tags and wire blobs from upstream error strings while
 *  preserving the machine prefix (`UPSTREAM_ERR:`, `HTTP_...`, `POISON_...`)
 *  that failover classification and telemetry rely on. */
export function sanitizeUpstreamError(raw: unknown, max = 200): string {
  const s = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : String(raw ?? "");
  if (!s) return "";
  const prefix = /^(?:UPSTREAM_ERR|HTTP_\d+|POISON_[A-Z_]+|PROTOCOL_[A-Z0-9_]+):\s*/.exec(s.trimStart())?.[0] ?? "";
  const blob = detectWireBlob(s) ?? (prefix ? detectWireBlob(s.trimStart().slice(prefix.length)) : null);
  if (blob) return `${prefix}upstream returned ${blob === "html_document" ? "an HTML page" : "raw HTTP headers"}`.slice(0, max);
  const clean = s.replace(/\r/g, "").replace(/<[^>\n]{1,200}>/g, "").replace(/[ \t]{2,}/g, " ").trim();
  return (clean || `${prefix}empty upstream error`).slice(0, max);
}

export function verifyCleanText(text: string): void {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("POISON_EMPTY: Zero content tokens");
  // A relay may return a failed generation as a 200 response. Only reject
  // the diagnostic envelope at the start, not ordinary discussion of TODOs.
  if (/^\[Generation failed\]\s*Reason\s*:/i.test(trimmed)) {
    throw new Error("POISON_SOFTBLOCK: Upstream generation failure notice");
  }
  const blob = detectWireBlob(trimmed);
  if (blob) {
    throw new Error(`POISON_SOFTBLOCK: Upstream ${blob === "html_document" ? "HTML page" : "raw HTTP headers"} instead of a completion`);
  }
  if (POISON_REGEX.test(trimmed.slice(0, 400))) {
    throw new Error("POISON_SOFTBLOCK: Upstream proxy error disguised as 200 OK");
  }
  if (trimmed.length >= 32 && computeShannonEntropy(trimmed.slice(0, 128)) < 1.15) {
    throw new Error("POISON_DEGENERATE: Low-entropy token collapse detected");
  }
}
