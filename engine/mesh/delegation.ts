/** Scoped delegation tokens (Packet 2).
 *
 * A sub-agent used to inherit the caller's credentials verbatim
 * (`authorization`, `x-admin-secret`, `x-api-key`, `x-forwarded-for`). Now
 * each delegation mints a fresh, narrow token instead:
 *
 *   kono_del_<tokenId>.<macHex>
 *
 * - `tokenId` is 16 crypto-random bytes, base64url.
 * - `macHex` is HMAC-SHA256(serverKey, tokenId), hex. The MAC proves the
 *   server minted the token; the scope is NOT in the token (nothing to
 *   tamper with) — it lives in a KV row.
 * - KV row `[delegation_tokens_v1, tokenId]`: { tokenId, namespace,
 *   roleToolList, depth: 1, createdAt, expiresAt, status, kind, role?,
 *   parentRunId? }. TTL 3600s. Minted fresh per delegation, revoked when
 *   the delegation ends (success, failure, or parent abort).
 * - The server key is 32 random bytes, persisted in KV at first mint if
 *   absent and cached in memory. It is INDEPENDENT of ADMIN_SECRET
 *   (ADMIN_SECRET may be unset — that must not weaken this). If KV is
 *   unavailable the key and rows live in memory only, so revocation does
 *   not survive a restart; that is documented, not silently assumed.
 *
 * Validation is two-stage:
 *   (1) the HTTP gate does a MAC check only — it proves the server minted
 *       the token and lets the request in as a delegated principal (no
 *       ROUTER_API_KEY needed);
 *   (2) chat setup (and the direct tool-execute path) does the async row
 *       check (row live + unexpired) and builds the scoped ToolCaps from
 *       the token's stored scope. A missing/expired/revoked row is a 401.
 * In-flight calls after revocation may finish; NEW requests with a revoked
 * token are refused.
 *
 * The token never appears in traces/logs: no trace or log call in this
 * repo captures request headers (verified for Packet 2 — `root.io` records
 * only the JSON body, which never carries the token), and this module never
 * logs a token value.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { kv } from "../../state.ts";
import type { DelegationScope } from "../../toolbox/types.ts";

export const DELEGATION_TOKEN_PREFIX = "kono_del_";
export const DELEGATION_TTL_MS = 3_600_000;
const ROW_PREFIX = "delegation_tokens_v1";
const KEY_ROW: Deno.KvKey = ["delegation_server_key_v1"];

export interface DelegationRow extends DelegationScope {
  createdAt: number;
  expiresAt: number;
  status: "live" | "revoked";
  role?: string;
  parentRunId?: string;
}

export interface DelegationMint {
  namespace: string;
  roleToolList: string[];
  kind: "subagent" | "specialist";
  role?: string;
  parentRunId?: string;
}

export type DelegationValidation =
  | { ok: true; row: DelegationRow }
  | { ok: false; reason: string };

/** Thrown by chat setup when a delegation token fails the row check. The
 *  /v1 gate 401s first in the normal path; this is the backstop that keeps
 *  a token revoked between gate and setup out of the agent loop. */
export class DelegationError extends Error {
  readonly status = 401;
  constructor(reason: string) {
    super(`Delegation token ${reason}`);
    this.name = "DelegationError";
  }
}

// ---------------------------------------------------------------------------
// Server key: KV-persisted, memory-cached, independent of ADMIN_SECRET.
// ---------------------------------------------------------------------------

let cachedKey: Uint8Array | null = null;
let memKey: Uint8Array | null = null;

function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function b64decode(s: string): Uint8Array {
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function b64url(bytes: Uint8Array): string {
  return b64encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function ensureDelegationKey(): Promise<Uint8Array> {
  if (cachedKey) return cachedKey;
  if (memKey) { cachedKey = memKey; return cachedKey; }
  try {
    const existing = await kv.get<{ key: string }>(KEY_ROW);
    if (existing.value?.key) {
      cachedKey = b64decode(existing.value.key);
      return cachedKey;
    }
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    // Atomic create-if-absent: a concurrent mint wins, we re-read its key.
    const commit = await kv.atomic().check({ key: KEY_ROW, versionstamp: null })
      .set(KEY_ROW, { key: b64encode(fresh) }).commit();
    if (commit.ok) {
      cachedKey = fresh;
      return cachedKey;
    }
    const raced = await kv.get<{ key: string }>(KEY_ROW);
    if (raced.value?.key) {
      cachedKey = b64decode(raced.value.key);
      return cachedKey;
    }
    cachedKey = fresh;
    return cachedKey;
  } catch {
    // KV unavailable: in-memory key only. Revocation across restarts needs
    // KV, so this deployment cannot revoke tokens made before a restart.
    memKey ??= crypto.getRandomValues(new Uint8Array(32));
    cachedKey = memKey;
    return cachedKey;
  }
}

/** True once the server key has been loaded into memory (by a mint or an
 *  explicit ensure). Sync MAC checks can only run after that. */
export function delegationKeyCached(): boolean {
  return cachedKey !== null;
}

// ---------------------------------------------------------------------------
// Token shape + MAC (sync; needs the cached key, or an explicit key).
// ---------------------------------------------------------------------------

export function parseDelegationToken(input: string): { tokenId: string; macHex: string; token: string } | null {
  const bare = input.startsWith("Bearer ") ? input.slice("Bearer ".length).trim() : input.trim();
  if (!bare.startsWith(DELEGATION_TOKEN_PREFIX)) return null;
  const rest = bare.slice(DELEGATION_TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0) return null;
  const tokenId = rest.slice(0, dot);
  const macHex = rest.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(tokenId)) return null;
  if (!/^[0-9a-f]{64}$/.test(macHex)) return null;
  return { tokenId, macHex, token: bare };
}

export function isDelegationTokenFormat(input: string): boolean {
  return parseDelegationToken(input) !== null;
}

function macFor(key: Uint8Array, tokenId: string): string {
  return createHmac("sha256", key).update(tokenId, "utf8").digest("hex");
}

function macMatches(key: Uint8Array, tokenId: string, macHex: string): boolean {
  const expected = Buffer.from(macFor(key, tokenId), "utf8");
  const actual = Buffer.from(macHex, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Sync MAC check against the in-memory cached key. Returns false when the
 *  key has not been loaded yet (callers that can await use
 *  `verifyDelegationMac` instead). */
export function verifyDelegationMacSync(token: string): boolean {
  const parsed = parseDelegationToken(token);
  if (!parsed || !cachedKey) return false;
  return macMatches(cachedKey, parsed.tokenId, parsed.macHex);
}

/** MAC check, loading the server key from KV first if needed. */
export async function verifyDelegationMac(token: string): Promise<boolean> {
  const parsed = parseDelegationToken(token);
  if (!parsed) return false;
  const key = await ensureDelegationKey();
  return macMatches(key, parsed.tokenId, parsed.macHex);
}

// ---------------------------------------------------------------------------
// KV rows (with an in-memory fallback if KV throws).
// ---------------------------------------------------------------------------

const memRows = new Map<string, DelegationRow>();
let kvRowsFailed = false;

async function getRow(tokenId: string): Promise<DelegationRow | null> {
  if (!kvRowsFailed) {
    try {
      const entry = await kv.get<DelegationRow>([ROW_PREFIX, tokenId]);
      return entry.value ?? null;
    } catch {
      kvRowsFailed = true;
    }
  }
  return memRows.get(tokenId) ?? null;
}

async function putRow(row: DelegationRow, expireInMs: number): Promise<void> {
  if (!kvRowsFailed) {
    try {
      await kv.set([ROW_PREFIX, row.tokenId], row, { expireIn: expireInMs });
      return;
    } catch {
      kvRowsFailed = true;
    }
  }
  memRows.set(row.tokenId, row);
}

// ---------------------------------------------------------------------------
// Mint / validate / revoke.
// ---------------------------------------------------------------------------

export async function mintDelegation(opts: DelegationMint): Promise<{ token: string; row: DelegationRow }> {
  const key = await ensureDelegationKey();
  const tokenId = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const macHex = macFor(key, tokenId);
  const token = `${DELEGATION_TOKEN_PREFIX}${tokenId}.${macHex}`;
  const now = Date.now();
  const row: DelegationRow = {
    tokenId,
    namespace: opts.namespace,
    roleToolList: [...opts.roleToolList],
    depth: 1,
    createdAt: now,
    expiresAt: now + DELEGATION_TTL_MS,
    status: "live",
    kind: opts.kind,
    ...(opts.role ? { role: opts.role } : {}),
    ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
  };
  await putRow(row, DELEGATION_TTL_MS);
  return { token, row };
}

export async function validateDelegation(token: string): Promise<DelegationValidation> {
  const parsed = parseDelegationToken(token);
  if (!parsed) return { ok: false, reason: "malformed delegation token" };
  if (!(await verifyDelegationMac(token))) return { ok: false, reason: "invalid delegation token" };
  const row = await getRow(parsed.tokenId);
  if (!row) return { ok: false, reason: "expired or revoked delegation token" };
  if (row.status !== "live") return { ok: false, reason: "revoked delegation token" };
  if (row.expiresAt <= Date.now()) return { ok: false, reason: "expired delegation token" };
  return { ok: true, row };
}

/** Revoke a token (full `kono_del_...` token or a bare tokenId). The row is
 *  kept with status `revoked` until its original expiry so validation can
 *  distinguish revoked from unknown. Missing rows are already dead. */
export async function revokeDelegation(tokenOrId: string): Promise<void> {
  const parsed = parseDelegationToken(tokenOrId);
  const tokenId = parsed ? parsed.tokenId : tokenOrId.trim();
  if (!tokenId) return;
  const row = await getRow(tokenId);
  if (!row || row.status === "revoked") return;
  const remain = Math.max(60_000, row.expiresAt - Date.now());
  await putRow({ ...row, status: "revoked" }, remain);
}

// ---------------------------------------------------------------------------
// Request helpers: bearer extraction, inspection, per-request stash.
// ---------------------------------------------------------------------------

/** Minimal request shape: anything with `req.header(name)`. */
export interface DelegationRequest {
  req: { header: (name: string) => string | null | undefined };
}

export function bearerToken(c: DelegationRequest): string | null {
  const auth = c.req.header("authorization");
  if (!auth) return null;
  return auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : auth.trim();
}

export function isDelegationBearer(c: DelegationRequest): boolean {
  const token = bearerToken(c);
  return token !== null && isDelegationTokenFormat(token);
}

export type DelegationInspection =
  | { status: "none" }
  | { status: "valid"; row: DelegationRow }
  | { status: "invalid"; reason: string };

/** One MAC + row check for a request. A valid row is stashed on the request
 *  context so the sync `toolCaps` can build scoped caps from it without a
 *  second KV read. */
export async function inspectDelegation(c: DelegationRequest & object): Promise<DelegationInspection> {
  // Already resolved for this request (chat setup, or an earlier call in the
  // same batch): the row was live then, and this request is one flight —
  // in-flight calls may finish after revocation; only NEW requests re-check.
  const stashed = stash.get(c);
  if (stashed) return { status: "valid", row: stashed };
  const token = bearerToken(c);
  if (token === null || !isDelegationTokenFormat(token)) return { status: "none" };
  const checked = await validateDelegation(token);
  if (!checked.ok) return { status: "invalid", reason: checked.reason };
  stashDelegation(c, checked.row);
  return { status: "valid", row: checked.row };
}

const stash = new WeakMap<object, DelegationRow>();

export function stashDelegation(c: object, row: DelegationRow): void {
  stash.set(c, row);
}

export function stashedDelegation(c: object): DelegationRow | undefined {
  return stash.get(c);
}

export function delegationScopeOf(row: DelegationRow): DelegationScope {
  return {
    tokenId: row.tokenId,
    namespace: row.namespace,
    roleToolList: [...row.roleToolList],
    depth: row.depth,
    kind: row.kind,
  };
}
