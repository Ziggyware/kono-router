/** Google sign-in + "use my keys when I'm logged in".
 *
 *  When the user signs in with Google, the app may read their "API keys"
 *  sheet (Sheets scope, their own account) and provision the provider key
 *  pool from it — the keys that were sitting in the sheet become live
 *  dispatch credentials ("use keys where applicable"). Key values go
 *  straight into the key pool's KV store and are never echoed, logged, or
 *  written to any file; only counts and provider names leave this module.
 *
 *  Configuration (Google Cloud Console → OAuth client, type "Web"):
 *    GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET — required for sign-in
 *    GOOGLE_REDIRECT_URI — optional; defaults to <origin>/v1/auth/google/callback
 *    KONO_GOOGLE_KEYS_SHEET_ID — optional; defaults to the user's linked sheet
 *
 *  All Google network calls go through one injectable fetch seam so tests
 *  can run the full flow without touching Google.
 */
import { kv, KV_STORAGE_STATUS } from "../state.ts";
import { parseSheetKeyRows, type SheetParseResult } from "./sheet-keys.ts";
import {
  addPoolKeysStored, keyPoolProvider, poolBaseUrl, poolDefaultModel,
  poolProviderUsable, setPoolEndpointStored, warmKeyPool,
} from "./key-pool.ts";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (url, init) => fetch(url, init);
/** Test seam: replace the fetch used for every Google call. */
export function setGoogleFetchForTest(f: FetchLike | null): void {
  fetchImpl = f ?? ((url, init) => fetch(url, init));
}

export const GOOGLE_SCOPES = [
  "openid", "email", "profile",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
].join(" ");

export const GOOGLE_SESSION_COOKIE = "kono_google_session";
export const OAUTH_STATE_COOKIE = "kono_oauth_state";
/** The user's "API keys" sheet — the source of truth for provider keys. */
export const DEFAULT_KEYS_SHEET_ID = "1HtTwMmAGlndSoF3NvDkGOt-s_711vnIfMXQkhMQ0C3U";

export function keysSheetId(): string {
  return Deno.env.get("KONO_GOOGLE_KEYS_SHEET_ID")?.trim() || DEFAULT_KEYS_SHEET_ID;
}

export interface GoogleAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** OAuth client config, or a setup message naming the env vars to set. */
export function googleAuthConfig(origin: string): GoogleAuthConfig | { error: string } {
  const clientId = Deno.env.get("GOOGLE_CLIENT_ID")?.trim() ?? "";
  const clientSecret = Deno.env.get("GOOGLE_CLIENT_SECRET")?.trim() ?? "";
  const redirectUri = Deno.env.get("GOOGLE_REDIRECT_URI")?.trim() ||
    `${origin.replace(/\/+$/, "")}/v1/auth/google/callback`;
  if (!clientId || !clientSecret) {
    return {
      error:
        "Google sign-in is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET " +
        "(Google Cloud Console → APIs & Services → Credentials → OAuth client ID, type Web; " +
        `add ${redirectUri} as an authorised redirect URI), then restart. ` +
        "You can also paste keys manually in Settings → Provider key pool.",
    };
  }
  return { clientId, clientSecret, redirectUri };
}

export function isGoogleAuthConfigured(): boolean {
  return Boolean(Deno.env.get("GOOGLE_CLIENT_ID")?.trim() && Deno.env.get("GOOGLE_CLIENT_SECRET")?.trim());
}

// ---------------------------------------------------------------------------
// Sessions (KV-backed; the id is 32 random bytes, unguessable, HttpOnly cookie)
// ---------------------------------------------------------------------------

export interface GoogleSession {
  id: string;
  email: string;
  name: string;
  picture: string;
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  scope: string;
  createdAt: number;
  lastSyncAt: number;
  lastSyncSummary: unknown;
}

const SESSION_PREFIX = "google_sessions_v1";
const SESSION_TTL_MS = 90 * 24 * 3600 * 1000;

export async function createGoogleSession(input: {
  email: string; name: string; picture: string;
  accessToken: string; accessTokenExpiresAt: number; refreshToken: string; scope: string;
}): Promise<GoogleSession> {
  const id = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const session: GoogleSession = { id, ...input, createdAt: Date.now(), lastSyncAt: 0, lastSyncSummary: null };
  await kv.set([SESSION_PREFIX, id], session);
  return session;
}

export async function getGoogleSession(id: string): Promise<GoogleSession | null> {
  if (!id || id.length < 32 || id.length > 128) return null;
  const entry = await kv.get([SESSION_PREFIX, id]).catch(() => null);
  const s = entry?.value as GoogleSession | null;
  if (!s || typeof s.email !== "string") return null;
  if (Date.now() - (s.createdAt ?? 0) > SESSION_TTL_MS) {
    await kv.delete([SESSION_PREFIX, id]).catch(() => {});
    return null;
  }
  return s;
}

export async function saveGoogleSession(s: GoogleSession): Promise<void> {
  await kv.set([SESSION_PREFIX, s.id], s);
}

export async function deleteGoogleSession(id: string): Promise<void> {
  if (id) await kv.delete([SESSION_PREFIX, id]).catch(() => {});
}

// ---------------------------------------------------------------------------
// Google endpoints (all through fetchImpl)
// ---------------------------------------------------------------------------

export interface GoogleTokenSet {
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  scope: string;
}

async function tokenRequest(params: Record<string, string>): Promise<GoogleTokenSet> {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const json = await res.json().catch(() => null) as
    | { access_token?: string; expires_in?: number; refresh_token?: string; scope?: string; error?: string; error_description?: string }
    | null;
  if (!res.ok || !json?.access_token) {
    throw new Error(`Google token exchange failed: ${json?.error_description || json?.error || `HTTP ${res.status}`}`);
  }
  return {
    accessToken: json.access_token,
    accessTokenExpiresAt: Date.now() + Math.max(60, Number(json.expires_in ?? 3600)) * 1000,
    refreshToken: json.refresh_token ?? "",
    scope: json.scope ?? GOOGLE_SCOPES,
  };
}

export function exchangeGoogleCode(code: string, redirectUri: string, cfg: GoogleAuthConfig): Promise<GoogleTokenSet> {
  return tokenRequest({
    code, client_id: cfg.clientId, client_secret: cfg.clientSecret,
    redirect_uri: redirectUri, grant_type: "authorization_code",
  });
}

export function refreshGoogleToken(refreshToken: string, cfg: GoogleAuthConfig): Promise<GoogleTokenSet> {
  return tokenRequest({
    refresh_token: refreshToken, client_id: cfg.clientId,
    client_secret: cfg.clientSecret, grant_type: "refresh_token",
  });
}

export async function fetchGoogleProfile(accessToken: string): Promise<{ email: string; name: string; picture: string }> {
  const res = await fetchImpl("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const json = await res.json().catch(() => null) as
    | { email?: string; name?: string; picture?: string }
    | null;
  if (!res.ok || !json?.email) throw new Error(`Google profile fetch failed (HTTP ${res.status})`);
  return { email: json.email, name: json.name ?? "", picture: json.picture ?? "" };
}

/** Read the user's key sheet (A1:H200 — the layouts are small and wide). */
export async function fetchKeySheetValues(accessToken: string, spreadsheetId: string): Promise<string[][]> {
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/A1:H200` +
    `?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`;
  const res = await fetchImpl(url, { headers: { authorization: `Bearer ${accessToken}` } });
  const json = await res.json().catch(() => null) as
    | { values?: unknown[][]; error?: { message?: string } }
    | null;
  if (!res.ok || !Array.isArray(json?.values)) {
    throw new Error(
      `Key sheet read failed: ${json?.error?.message || `HTTP ${res.status}`}. ` +
        "Check the sheet is shared with the signed-in Google account and the Sheets scope was granted.",
    );
  }
  return json.values!.map((row) => row.map((c) => (typeof c === "string" ? c : c == null ? "" : String(c))));
}

// ---------------------------------------------------------------------------
// Provisioning: sheet rows → provider key pool ("use keys where applicable")
// ---------------------------------------------------------------------------

export interface ProvisionSummary {
  providers: Array<{
    provider: string;
    name: string;
    added: number;
    total: number;
    usable: boolean;
    base_url: string | null;
    model: string | null;
  }>;
  non_llm: Array<{ label: string; count: number; note: string }>;
  skipped: Array<{ label: string; reason: string }>;
}

/** OpenAI-compatible model listing for a sheet-supplied endpoint, used to
 *  pick a default model when the sheet gives a base URL but no model. */
async function discoverDefaultModel(baseUrl: string, key: string): Promise<string> {
  const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return "";
  const json = await res.json().catch(() => null) as { data?: Array<{ id?: unknown }> } | null;
  const ids = (json?.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
  return ids[0] ?? "";
}

/** Provision parsed sheet entries into the key pool + endpoint overrides. */
export async function provisionSheetKeys(result: SheetParseResult): Promise<ProvisionSummary> {
  await warmKeyPool();
  const summary: ProvisionSummary = { providers: [], non_llm: [], skipped: [] };
  for (const entry of result.entries) {
    const spec = keyPoolProvider(entry.provider);
    if (!entry.llm || !spec || spec.kind !== "llm") {
      if (entry.keys.length) {
        summary.non_llm.push({
          label: entry.labels[0] || entry.provider,
          count: entry.keys.length,
          note: spec?.kind === "non-llm"
            ? `${spec.name}: recognised but never sent to a chat endpoint`
            : "no known chat endpoint for this label",
        });
      } else {
        summary.skipped.push({ label: entry.labels[0] || entry.provider, reason: "no usable key material" });
      }
      continue;
    }
    if (entry.baseUrl) {
      await setPoolEndpointStored(entry.provider, { baseUrl: entry.baseUrl });
    }
    let added = 0;
    let total = 0;
    if (entry.keys.length) {
      const r = await addPoolKeysStored(entry.provider, entry.keys.join("\n"));
      added = r.added;
      total = r.total;
    }
    // A sheet-supplied endpoint without a default model stays unusable:
    // ask its own /models once and pin the best-id entry as the default.
    if (poolBaseUrl(spec) && !poolDefaultModel(spec) && entry.keys.length) {
      const model = await discoverDefaultModel(poolBaseUrl(spec), entry.keys[0]).catch(() => "");
      if (model) await setPoolEndpointStored(entry.provider, { model });
    }
    summary.providers.push({
      provider: entry.provider,
      name: spec.name,
      added,
      total,
      usable: poolProviderUsable(spec),
      base_url: poolBaseUrl(spec) || null,
      model: poolDefaultModel(spec) || null,
    });
  }
  for (const s of result.skipped) {
    summary.skipped.push({ label: s.label, reason: s.reason });
  }
  return summary;
}

/** One-shot: parse rows and provision. Convenience for the auth route. */
export async function provisionSheetRows(rows: unknown[][]): Promise<ProvisionSummary> {
  return provisionSheetKeys(parseSheetKeyRows(rows));
}

/** Build the Set-Cookie value for a session id. */
export function sessionSetCookie(id: string, secure: boolean): string {
  return `${GOOGLE_SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.round(SESSION_TTL_MS / 1000)}` +
    (secure ? "; Secure" : "");
}

export function sessionClearCookie(secure: boolean): string {
  return `${GOOGLE_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` + (secure ? "; Secure" : "");
}

export function parseCookie(header: string | undefined, name: string): string {
  if (!header) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

export function oauthStateSetCookie(state: string, secure: boolean): string {
  return `${OAUTH_STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600` + (secure ? "; Secure" : "");
}

export function oauthStateClearCookie(secure: boolean): string {
  return `${OAUTH_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` + (secure ? "; Secure" : "");
}

/** Keep TypeScript honest about KV persistence in summaries. */
export function storagePersistent(): boolean {
  return KV_STORAGE_STATUS.persistent;
}
