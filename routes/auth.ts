/** Google sign-in and account-key sync endpoints. See engine/google-auth.ts
 *  for the design. No key value is ever echoed by any route here; the sync
 *  response carries counts and provider names only. */
import { honoApp } from "../state.ts";
import type { Context } from "hono";
import {
  createGoogleSession, deleteGoogleSession, exchangeGoogleCode, fetchGoogleProfile,
  fetchKeySheetValues, getGoogleSession, googleAuthConfig, isGoogleAuthConfigured,
  keysSheetId, oauthStateClearCookie, oauthStateSetCookie, parseCookie,
  GOOGLE_SCOPES, GOOGLE_SESSION_COOKIE, OAUTH_STATE_COOKIE,
  provisionSheetRows, refreshGoogleToken, saveGoogleSession,
  sessionClearCookie, sessionSetCookie,
} from "../engine/google-auth.ts";

function secureCookie(c: Context): boolean {
  return (c.req.header("x-forwarded-proto") ?? "").includes("https") ||
    (c.req.header("origin") ?? "").startsWith("https://");
}

function requestOrigin(c: Context): string {
  const fwd = c.req.header("x-forwarded-host") ?? c.req.header("host") ?? "localhost";
  const proto = secureCookie(c) ? "https" : "http";
  return `${proto}://${fwd}`;
}

function safeReturnPath(raw: string | undefined): string {
  // Same-origin paths only: "/x", never "//host" or absolute URLs.
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  return raw.slice(0, 300);
}

async function sessionFrom(c: Context) {
  const sid = parseCookie(c.req.header("cookie"), GOOGLE_SESSION_COOKIE);
  return sid ? await getGoogleSession(sid) : null;
}

export function registerAuthRoutes() {
  honoApp.get("/v1/auth/google/status", async (c) => {
    c.header("Cache-Control", "no-store");
    const session = await sessionFrom(c);
    return c.json({
      configured: isGoogleAuthConfigured(),
      signed_in: Boolean(session),
      email: session?.email ?? null,
      name: session?.name ?? null,
      picture: session?.picture ?? null,
      sheet_id: keysSheetId(),
      last_sync_at: session?.lastSyncAt || null,
      last_sync: session?.lastSyncSummary ?? null,
      ...(isGoogleAuthConfigured() ? {} : {
        setup: googleAuthConfig(requestOrigin(c)),
      }),
    });
  });

  honoApp.get("/v1/auth/me", async (c) => {
    c.header("Cache-Control", "no-store");
    const session = await sessionFrom(c);
    return c.json({
      signed_in: Boolean(session),
      email: session?.email ?? null,
      name: session?.name ?? null,
      picture: session?.picture ?? null,
    });
  });

  honoApp.get("/v1/auth/google/start", (c) => {
    const cfg = googleAuthConfig(requestOrigin(c));
    if ("error" in cfg) {
      return c.json({ error: { message: cfg.error } }, 503);
    }
    const state = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const ret = safeReturnPath(c.req.query("return"));
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", cfg.clientId);
    url.searchParams.set("redirect_uri", cfg.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", GOOGLE_SCOPES);
    url.searchParams.set("state", `${state}|${ret}`);
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
    c.header("Set-Cookie", oauthStateSetCookie(state, secureCookie(c)));
    c.header("Cache-Control", "no-store");
    return c.redirect(url.toString(), 302);
  });

  honoApp.get("/v1/auth/google/callback", async (c) => {
    c.header("Cache-Control", "no-store");
    const cfg = googleAuthConfig(requestOrigin(c));
    if ("error" in cfg) return c.json({ error: { message: cfg.error } }, 503);
    const code = c.req.query("code") ?? "";
    const stateParam = c.req.query("state") ?? "";
    const expected = parseCookie(c.req.header("cookie"), OAUTH_STATE_COOKIE);
    const sep = stateParam.indexOf("|");
    const state = sep < 0 ? stateParam : stateParam.slice(0, sep);
    const ret = safeReturnPath(sep < 0 ? "/" : stateParam.slice(sep + 1));
    if (!code || !expected || state !== expected) {
      return c.json({ error: { message: "Google sign-in failed: state mismatch or missing code. Try signing in again." } }, 400);
    }
    try {
      const tokens = await exchangeGoogleCode(code, cfg.redirectUri, cfg);
      const profile = await fetchGoogleProfile(tokens.accessToken);
      const session = await createGoogleSession({ ...profile, ...tokens });
      c.header("Set-Cookie", sessionSetCookie(session.id, secureCookie(c)));
      c.header("Set-Cookie", oauthStateClearCookie(secureCookie(c)), { append: true });
      return c.redirect(ret, 302);
    } catch (e) {
      return c.json({ error: { message: e instanceof Error ? e.message : "Google sign-in failed." } }, 502);
    }
  });

  honoApp.post("/v1/auth/google/logout", async (c) => {
    c.header("Cache-Control", "no-store");
    const sid = parseCookie(c.req.header("cookie"), GOOGLE_SESSION_COOKIE);
    if (sid) await deleteGoogleSession(sid);
    c.header("Set-Cookie", sessionClearCookie(secureCookie(c)));
    return c.json({ ok: true });
  });

  honoApp.post("/v1/auth/google/sync-keys", async (c) => {
    c.header("Cache-Control", "no-store");
    const session = await sessionFrom(c);
    if (!session) return c.json({ error: { message: "Sign in with Google first." } }, 401);
    const cfg = googleAuthConfig(requestOrigin(c));
    if ("error" in cfg) return c.json({ error: { message: cfg.error } }, 503);
    const body = await c.req.json().catch(() => null) as { sheet_id?: unknown } | null;
    const sheetId = typeof body?.sheet_id === "string" && body.sheet_id.trim()
      ? body.sheet_id.trim().slice(0, 200)
      : keysSheetId();
    try {
      let tokens = { accessToken: session.accessToken, accessTokenExpiresAt: session.accessTokenExpiresAt, refreshToken: session.refreshToken, scope: session.scope };
      if (Date.now() > session.accessTokenExpiresAt - 60_000) {
        if (!session.refreshToken) {
          return c.json({ error: { message: "Google session expired without a refresh token. Sign out and sign in again." } }, 401);
        }
        tokens = await refreshGoogleToken(session.refreshToken, cfg);
        session.accessToken = tokens.accessToken;
        session.accessTokenExpiresAt = tokens.accessTokenExpiresAt;
        session.refreshToken = tokens.refreshToken || session.refreshToken;
        session.scope = tokens.scope;
      }
      const rows = await fetchKeySheetValues(session.accessToken, sheetId);
      const summary = await provisionSheetRows(rows);
      session.lastSyncAt = Date.now();
      const payload = {
        sheet_id: sheetId,
        providers: summary.providers.map((p) => ({
          provider: p.provider, name: p.name, added: p.added, total: p.total,
          usable: p.usable, base_url: p.base_url, model: p.model,
        })),
        non_llm: summary.non_llm,
        skipped: summary.skipped,
        at: session.lastSyncAt,
      };
      session.lastSyncSummary = payload;
      await saveGoogleSession(session);
      return c.json({ ok: true, ...payload });
    } catch (e) {
      return c.json({ error: { message: e instanceof Error ? e.message : "Key sync failed." } }, 502);
    }
  });
}
