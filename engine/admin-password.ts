// engine/admin-password.ts — the admin credential, one source of truth.
//
// Two ways an admin credential can exist:
//   1. ADMIN_SECRET in the server environment (deployment-owned; always
//      works, takes precedence for recovery — change it in the host's
//      env settings).
//   2. An admin password saved from the Tools tab, stored in KV as a
//      salted scrypt hash, never plaintext.
//
// Before this module every guard read the env var itself and only some
// trimmed it: main.ts trimmed, requireAdmin / isAdminContext / the
// environment and specific-endpoint gates did not, while the UI trims
// what the user types. An ADMIN_SECRET pasted into the host with a
// trailing space or newline therefore rejected the correct password
// forever ("admin ✗ 403 Forbidden: Invalid x-admin-secret" on Save &
// test) with no hint why. All guards now verify through here, and the
// env value is trimmed once, centrally.
//
// Fail-closed is preserved: with neither credential configured there is
// no admin tier. The one exception is bootstrap — setting the first
// password — which the route guards with the router API key when one
// is configured (see routes/admin-password.ts).
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { kv } from "../state.ts";

export const ADMIN_PASSWORD_KV_KEY = ["admin_password_v1"] as const;
export const ADMIN_PASSWORD_MIN_LENGTH = 8;
export const ADMIN_PASSWORD_MAX_LENGTH = 256;

interface AdminPasswordRecord {
  algo: "scrypt";
  salt: string; // hex
  hash: string; // hex
  updated_at: number;
}

// scrypt cost: ~5 ms per verify on a small instance. Admin checks ride
// chat/tool requests (isAdminContext is sync), so successful verifies
// are cached by credential digest and the KDF runs once per password
// per process, not once per request.
const SCRYPT = { N: 8192, r: 8, p: 1, keylen: 32 } as const;

let cachedRecord: AdminPasswordRecord | null = null;
let recordLoaded = false;
let recordLoad: Promise<void> | null = null;
const verifiedDigests = new Set<string>();

/** The deployment's ADMIN_SECRET, trimmed. Empty means not configured. */
export function envAdminSecret(): string {
  return Deno.env.get("ADMIN_SECRET")?.trim() ?? "";
}

function digestOf(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const da = Buffer.from(digestOf(a), "hex");
  const db = Buffer.from(digestOf(b), "hex");
  return timingSafeEqual(da, db);
}

function isRecord(value: unknown): value is AdminPasswordRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return r.algo === "scrypt" && typeof r.salt === "string" && typeof r.hash === "string";
}

/** Load (once, coalesced) the stored-password record into memory. */
export function warmAdminPassword(): Promise<void> {
  if (recordLoaded) return Promise.resolve();
  recordLoad ??= (async () => {
    try {
      const entry = await kv.get(ADMIN_PASSWORD_KV_KEY);
      cachedRecord = isRecord(entry.value) ? entry.value : null;
    } catch {
      cachedRecord = null; // KV unreachable: env credential still works
    }
    recordLoaded = true;
  })().finally(() => {
    recordLoad = null;
  });
  return recordLoad;
}

/** True when any admin credential exists (env, or stored once warmed). */
export function adminConfigured(): boolean {
  return Boolean(envAdminSecret()) || cachedRecord !== null;
}

export type AdminCredentialSource = "environment" | "saved" | "both" | "none";

export function adminCredentialSource(): AdminCredentialSource {
  const env = Boolean(envAdminSecret());
  const saved = cachedRecord !== null;
  return env && saved ? "both" : env ? "environment" : saved ? "saved" : "none";
}

function verifyStoredSync(provided: string): boolean {
  if (!cachedRecord || !provided) return false;
  const digest = digestOf(provided);
  if (verifiedDigests.has(digest)) return true;
  let derived: Buffer;
  try {
    derived = scryptSync(provided, Buffer.from(cachedRecord.salt, "hex"), SCRYPT.keylen, SCRYPT);
  } catch {
    return false;
  }
  const expected = Buffer.from(cachedRecord.hash, "hex");
  const ok = derived.length === expected.length && timingSafeEqual(derived, expected);
  if (ok) verifiedDigests.add(digest);
  return ok;
}

/**
 * Sync credential check for hot paths (isAdminContext, rate-limit
 * exemption). The stored record must have been warmed — boot and every
 * admin route do that; a cold cache fails closed for the saved
 * password while the env credential always verifies.
 */
export function verifyAdminCredentialSync(provided: string): boolean {
  if (!provided) return false;
  const env = envAdminSecret();
  if (env && safeEqual(provided, env)) return true;
  return verifyStoredSync(provided);
}

/** Async check for admin routes: warms the stored record first. */
export async function verifyAdminCredential(provided: string): Promise<boolean> {
  if (!provided) return false;
  await warmAdminPassword();
  return verifyAdminCredentialSync(provided);
}

/**
 * Save a new admin password (hashed) and make it live in this process
 * immediately. Throws on storage failure; the caller names the reason.
 * Never logs or returns the password.
 */
export async function setAdminPassword(password: string): Promise<void> {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  const record: AdminPasswordRecord = {
    algo: "scrypt",
    salt: salt.toString("hex"),
    hash: hash.toString("hex"),
    updated_at: Date.now(),
  };
  await kv.set(ADMIN_PASSWORD_KV_KEY, record);
  cachedRecord = record;
  recordLoaded = true;
  verifiedDigests.clear();
  verifiedDigests.add(digestOf(password));
}

/** Test seam: drop the stored password and all in-memory state. */
export async function clearAdminPasswordForTest(): Promise<void> {
  await kv.delete(ADMIN_PASSWORD_KV_KEY).catch(() => undefined);
  cachedRecord = null;
  recordLoaded = false;
  verifiedDigests.clear();
}
