/** Parse the user's "API keys" Google sheet into provider provisioning
 *  entries. Pure: rows in, structured entries out — no KV, no network, no
 *  key values ever logged or echoed.
 *
 *  The sheet is free-form (the user's own layout), so classification is
 *  layered, strongest signal first:
 *
 *    1. row/section labels ("groq", "open router", "gemini api", …) map to
 *       key-pool providers, case/punctuation-insensitively;
 *    2. key SHAPES map when the label is blank or unknown
 *       (sk-or-v1-… → openrouter, gsk_… → groq, vtwn_… → Val Town, …);
 *    3. URL cells in a key row become the provider's base URL (e.g. the
 *       ZeroLimitAI row) — a URL is never treated as a key;
 *    4. credential halves are folded: `account-x:secret` combined forms win
 *       over the bare id/secret cells that only exist to build them, and a
 *       pair split across two rows (id above, secret below) is joined;
 *    5. keys listed twice (an "all" row plus per-account rows) are deduped.
 *
 *  Non-LLM tokens (Val Town deploy tokens, …) are recognised and reported
 *  but never marked for chat pooling — mirroring the key pool's rule.
 */

/** One provider's provisioning batch from the sheet. */
export interface SheetKeyEntry {
  /** KEY_POOL_PROVIDERS id (llm kind), or a raw label when unknown. */
  provider: string;
  /** True when this maps to a known LLM provider that keys can pool into. */
  llm: boolean;
  keys: string[];
  /** Endpoint URL from the sheet (only when the row carried one). */
  baseUrl?: string;
  /** Source label(s) for reporting. */
  labels: string[];
}

export interface SheetParseResult {
  entries: SheetKeyEntry[];
  skipped: Array<{ label: string; values: string[]; reason: string }>;
}

const KEY_POOL_IDS = new Set([
  "openrouter", "pollinations", "zerolimitai", "gemini", "openai", "groq",
  "siliconflow", "together", "fireworks", "apifeeellm", "cerebras",
  "sambanova", "github-models", "mistral", "cloudflare", "deepinfra",
  "orcarouter", "huggingface", "azure-openai", "inception", "anthropic",
  "nvidia", "kimi", "deepseek", "llm7", "runcrate", "arena", "muse",
]);
const NON_LLM_IDS = new Set([
  "valtown", "etherscan", "stripe", "runway", "turso", "cjdropshipping",
  "magicweave", "mcp-bridge", "router",
]);

/** Normalised label → provider id. */
const LABEL_PROVIDER: Record<string, string> = {
  "vt api token": "valtown", "vt": "valtown", "valtown": "valtown", "val town": "valtown",
  "open router": "openrouter", "openrouter": "openrouter", "or": "openrouter",
  "pollinations": "pollinations", "enter pollinations ai": "pollinations",
  "enter.pollinations.ai": "pollinations",
  "zerolimitai": "zerolimitai", "zero limit ai": "zerolimitai",
  "gemini api": "gemini", "gemini": "gemini", "google": "gemini",
  "google gemini": "gemini",
  "openai": "openai",
  "groq": "groq",
  "siliconflow": "siliconflow", "silicon flow": "siliconflow", "siliconflowcn": "siliconflow",
  "together": "together", "together ai": "together",
  "fireworks": "fireworks", "fireworks ai": "fireworks",
  "apifeeellm": "apifeeellm", "api fee llm": "apifeeellm",
  "cerebras": "cerebras",
  "sambanova": "sambanova", "samba nova": "sambanova",
  "github": "github-models", "github models": "github-models", "models chat": "github-models",
  "content reader": "github-models",
  "mistral": "mistral", "deepseek": "deepseek", "anthropic": "anthropic",
  "claude": "anthropic", "nvidia": "nvidia", "kimi": "kimi", "moonshot": "kimi",
  "huggingface": "huggingface", "hf": "huggingface", "cloudflare": "cloudflare",
  "deepinfra": "deepinfra", "llm7": "llm7", "inception": "inception",
};

function normLabel(raw: string): string {
  return raw.toLowerCase().trim().replace(/[_\-]+/g, " ").replace(/\s+/g, " ");
}

/** Map a row/section label to a provider id ("" when unknown). */
export function providerForLabel(raw: string): string {
  const n = normLabel(raw);
  if (LABEL_PROVIDER[n]) return LABEL_PROVIDER[n];
  const tight = n.replace(/\s+/g, "");
  if (KEY_POOL_IDS.has(tight)) return tight;
  return "";
}

/** Key-shape → provider id ("" when the shape says nothing). */
export function providerForKeyShape(key: string): string {
  if (/^sk-or-v1-/i.test(key)) return "openrouter";
  if (/^gsk_/i.test(key)) return "groq";
  if (/^tgp_v1_/i.test(key)) return "together";
  if (/^fw_/i.test(key)) return "fireworks";
  if (/^apf_/i.test(key)) return "apifeeellm";
  if (/^csk-/i.test(key)) return "cerebras";
  if (/^zlai_/i.test(key)) return "zerolimitai";
  if (/^vtwn_/i.test(key)) return "valtown";
  if (/^github_pat_/i.test(key)) return "github-models";
  if (/^ghp_/i.test(key)) return "github-models";
  if (/^sk-proj-/i.test(key)) return "openai";
  // Bare sk-… keys are brand-ambiguous (OpenAI / SiliconFlow / gateways):
  // only the row label may place them.
  return "";
}

const EMAILISH = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URLISH = /^https?:\/\//i;
/** `account-x…:secret` / `master-x…:secret` combined credential forms. */
const COMBINED_CRED = /^(?:account|master|key|api)-[\w-]{6,}:[\w-]{8,}$/i;
const ID_HALF = /^(?:account|master)-[\w-]{6,}$/i;

/** A cell that can be a key value: long, single-token, not a URL/email/label. */
function isKeyLike(part: string): boolean {
  if (part.length < 16 || part.length > 500) return false;
  if (/\s/.test(part) || EMAILISH.test(part) || URLISH.test(part)) return false;
  if (!/^[\w.+:\/-]+$/.test(part)) return false;
  // A bare `account-x` id is a credential HALF, not a key; combined `a:b` is.
  if (ID_HALF.test(part)) return false;
  return true;
}

function looksLikeModelOrLabel(part: string): boolean {
  return !isKeyLike(part) && !URLISH.test(part);
}

function splitCell(cell: string): string[] {
  // Cells may hold one value or a comma/semicolon/whitespace-separated list
  // ("all" rows). Combined `a:b` credentials never contain separators.
  return cell.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

function cellUrl(cell: string): string | null {
  const t = cell.trim();
  return URLISH.test(t) && t.length < 500 && !/\s/.test(t) ? t.replace(/\/+$/, "") : null;
}

interface Bucket {
  provider: string;
  llm: boolean;
  keys: string[];
  baseUrl?: string;
  labels: Set<string>;
}

/** Parse sheet rows (arrays of cell strings) into provisioning entries. */
export function parseSheetKeyRows(rows: ReadonlyArray<ReadonlyArray<unknown>>): SheetParseResult {
  const buckets = new Map<string, Bucket>();
  const skipped: SheetParseResult["skipped"] = [];
  const bucket = (id: string): Bucket => {
    let b = buckets.get(id);
    if (!b) {
      b = { provider: id, llm: KEY_POOL_IDS.has(id), keys: [], labels: new Set() };
      buckets.set(id, b);
    }
    return b;
  };

  let section = ""; // provider id established by a section label
  let sectionRaw = "";
  // Split-pair memory: bare id halves awaiting a secret in the next row.
  const pendingHalves: Array<{ bucket: Bucket; idPart: string; row: number; col: number }> = [];

  const cellsOf = (row: ReadonlyArray<unknown>): string[] =>
    row.map((c) => (typeof c === "string" ? c.trim() : c == null ? "" : String(c).trim()));

  for (let r = 0; r < rows.length; r++) {
    const cells = cellsOf(rows[r] ?? []);
    if (!cells.some(Boolean)) {
      // Blank row ends a credential-pair block but not the section.
      pendingHalves.length = 0;
      continue;
    }

    // Join split credential pairs from the previous row (id above, secret
    // below in the same column): "account-x" / next-row "secret" → "account-x:secret".
    for (const h of pendingHalves.splice(0)) {
      const below = cells[h.col] ?? "";
      const parts = splitCell(below);
      const secret = parts.find((p) => isKeyLike(p) && !COMBINED_CRED.test(p) && !ID_HALF.test(p));
      if (secret) {
        pushKey(h.bucket, `${h.idPart}:${secret}`, h.bucket.provider);
      } else {
        skipped.push({ label: `${h.idPart} (split pair)`, values: [], reason: "credential id without a secret row below it" });
      }
    }

    const [a = "", ...rest] = cells;
    const label = a.trim();
    const rowLabelProvider = label ? providerForLabel(label) : "";
    // A header/section row is label + non-key words ("API key name", "Key").
    const restHasKeys = rest.some((c) => splitCell(c).some((p) => isKeyLike(p) || COMBINED_CRED.test(p)));

    if (label && rowLabelProvider && !restHasKeys) {
      section = rowLabelProvider;
      sectionRaw = label;
      continue;
    }
    if (label && !rowLabelProvider && !restHasKeys && looksLikeModelOrLabel(label) && label.length < 60) {
      // Unknown section header (e.g. "ziggyware" with no key on the row):
      // remember the label; keys on later blank-label rows inherit it.
      section = "";
      sectionRaw = label;
      continue;
    }

    // Key rows: every cell may hold keys, a URL, or a small label (account
    // name, "all", …). Placement: a high-confidence key SHAPE wins over the
    // row label (the groq account columns sit on the siliconflow row), then
    // the row/section label, then the shape as last resort. A row whose own
    // label is unknown does NOT inherit the previous section — it stands
    // alone (shape-classified or reported), so one service's keys never
    // bleed into the previous provider.
    const rowProvider = rowLabelProvider || (label ? "" : section);
    const rowRawLabel = label || sectionRaw;
    if (rowLabelProvider) {
      section = rowLabelProvider;
      sectionRaw = label;
    }
    const orphanKeys: string[] = [];
    const orphanUrls: string[] = [];
    for (let col = 1; col < cells.length; col++) {
      const cell = cells[col];
      if (!cell) continue;
      const url = cellUrl(cell);
      if (url) {
        if (rowProvider) {
          const b = bucket(rowProvider);
          if (rowRawLabel) b.labels.add(rowRawLabel);
          b.baseUrl = url;
        } else orphanUrls.push(url);
        continue;
      }
      for (const part of splitCell(cell)) {
        if (ID_HALF.test(part)) {
          // Credential id half: pair with the next row's secret when present.
          if (rowProvider) {
            const b = bucket(rowProvider);
            if (rowRawLabel) b.labels.add(rowRawLabel);
            pendingHalves.push({ bucket: b, idPart: part, row: r, col });
          } else orphanKeys.push(part);
          continue;
        }
        if (!isKeyLike(part) && !COMBINED_CRED.test(part)) continue;
        const shape = providerForKeyShape(part);
        const target = shape || rowProvider;
        if (target) {
          const b = bucket(target);
          if (rowRawLabel) b.labels.add(rowRawLabel);
          pushKey(b, part, target);
        } else orphanKeys.push(part);
      }
    }
    if (orphanKeys.length || orphanUrls.length) {
      skipped.push({
        label: rowRawLabel || "(unlabeled)",
        values: [...orphanKeys, ...orphanUrls],
        reason: orphanKeys.length
          ? "no known provider for these values (no row label and no recognisable key shape)"
          : "endpoint URL without a known provider",
      });
    }
  }

  // Any id halves never paired below: they were display cells for combined
  // credentials seen elsewhere. Drop them silently unless nothing else came
  // from that bucket.
  for (const h of pendingHalves) {
    if (h.bucket.keys.length === 0) {
      skipped.push({ label: h.idPart, values: [], reason: "credential id without a secret" });
    }
  }

  // Fold credential halves: when a combined `id:secret` exists, the bare
  // `id` and bare `secret` cells that compose it are display artefacts.
  for (const b of buckets.values()) {
    b.keys = dedupeFold(b.keys);
  }

  const entries: SheetKeyEntry[] = [];
  for (const b of buckets.values()) {
    if (!b.keys.length && !b.baseUrl) continue;
    entries.push({
      provider: b.provider,
      llm: b.llm,
      keys: b.keys,
      ...(b.baseUrl ? { baseUrl: b.baseUrl } : {}),
      labels: [...b.labels],
    });
  }
  return { entries, skipped };
}

function pushKey(b: Bucket, key: string, provider: string): void {
  void provider;
  if (!b.keys.includes(key)) b.keys.push(key);
}

/** Drop bare halves of combined `id:secret` credentials and duplicates. */
function dedupeFold(keys: string[]): string[] {
  const combined = keys.filter((k) => k.includes(":") && !URLISH.test(k));
  const out: string[] = [];
  for (const k of keys) {
    if (out.includes(k)) continue;
    if (combined.some((c) => c !== k && c.includes(k))) continue; // half of a combined form
    out.push(k);
  }
  return out;
}
