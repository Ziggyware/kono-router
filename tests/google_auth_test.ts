/** Google sign-in + account-key sync, end-to-end through the real Hono app
 *  with every Google call mocked. No real credentials appear anywhere. */
import { app } from "../main.ts";
import { poolKeysFor, poolBaseUrl, poolDefaultModel, resetKeyPoolForTest, keyPoolProvider } from "../engine/key-pool.ts";
import { GOOGLE_SESSION_COOKIE } from "../engine/google-auth.ts";

// deno-lint-ignore-file no-explicit-any

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const realFetch = globalThis.fetch;

const SHEET_VALUES = [
  ["", "vtwn_testtoken00112233445566"],
  ["zerolimitai", "zlai_testkey00112233445566778899aabbccddeeff00112233444455566677788", "https://www.zerolimitai.example/api/v1"],
  ["open router", "sk-or-v1-testkeyone000000", "", "acct2", "sk-or-v1-testkeytwo000000"],
  ["groq", "user@example.com", "gsk_testkeygroq0000000001"],
];

let mockCalls: Array<{ url: string; method: string; auth: string }> = [];

function installMock() {
  mockCalls = [];
  globalThis.fetch = ((input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    const method = init?.method ?? "GET";
    const auth = init?.headers?.authorization ?? init?.headers?.Authorization ?? "";
    mockCalls.push({ url, method, auth: String(auth) });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return Promise.resolve(new Response(JSON.stringify({
        access_token: "at-synthetic", expires_in: 3600,
        refresh_token: "rt-synthetic", scope: "openid email profile https://www.googleapis.com/auth/spreadsheets.readonly",
      }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (url.startsWith("https://www.googleapis.com/oauth2/v2/userinfo")) {
      return Promise.resolve(new Response(JSON.stringify({
        email: "tester@example.com", name: "Tester", picture: "",
      }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (url.startsWith("https://sheets.googleapis.com/v4/spreadsheets/")) {
      return Promise.resolve(new Response(JSON.stringify({ values: SHEET_VALUES }), {
        status: 200, headers: { "content-type": "application/json" },
      }));
    }
    if (url === "https://www.zerolimitai.example/api/v1/models") {
      return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "zl-model-1" }] }), {
        status: 200, headers: { "content-type": "application/json" },
      }));
    }
    return Promise.resolve(new Response("not mocked: " + url, { status: 599 }));
  }) as typeof globalThis.fetch;
}

function restoreMock() {
  globalThis.fetch = realFetch;
}

function cookiesOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of (res.headers as any).getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""]) {
    const [pair] = raw.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

async function withGoogleEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevId = Deno.env.get("GOOGLE_CLIENT_ID");
  const prevSecret = Deno.env.get("GOOGLE_CLIENT_SECRET");
  const prevRedirect = Deno.env.get("GOOGLE_REDIRECT_URI");
  Deno.env.set("GOOGLE_CLIENT_ID", "test-client-id.apps.googleusercontent.com");
  Deno.env.set("GOOGLE_CLIENT_SECRET", "test-secret");
  Deno.env.delete("GOOGLE_REDIRECT_URI");
  resetKeyPoolForTest();
  installMock();
  try {
    return await fn();
  } finally {
    restoreMock();
    resetKeyPoolForTest();
    if (prevId === undefined) Deno.env.delete("GOOGLE_CLIENT_ID"); else Deno.env.set("GOOGLE_CLIENT_ID", prevId);
    if (prevSecret === undefined) Deno.env.delete("GOOGLE_CLIENT_SECRET"); else Deno.env.set("GOOGLE_CLIENT_SECRET", prevSecret);
    if (prevRedirect === undefined) Deno.env.delete("GOOGLE_REDIRECT_URI"); else Deno.env.set("GOOGLE_REDIRECT_URI", prevRedirect);
  }
}

Deno.test("google auth: unconfigured → clear setup message, no crash", async () => {
  const prevId = Deno.env.get("GOOGLE_CLIENT_ID");
  const prevSecret = Deno.env.get("GOOGLE_CLIENT_SECRET");
  Deno.env.delete("GOOGLE_CLIENT_ID");
  Deno.env.delete("GOOGLE_CLIENT_SECRET");
  try {
    const res = await app.request("/v1/auth/google/status");
    const data = await res.json();
    assert(data.configured === false, "not configured");
    assert(String(data.setup?.error ?? data.setup ?? "").includes("GOOGLE_CLIENT_ID"), "names the env to set");
    const start = await app.request("/v1/auth/google/start");
    assert(start.status === 503, `start refuses when unconfigured: ${start.status}`);
  } finally {
    if (prevId !== undefined) Deno.env.set("GOOGLE_CLIENT_ID", prevId);
    if (prevSecret !== undefined) Deno.env.set("GOOGLE_CLIENT_SECRET", prevSecret);
  }
});

Deno.test("google auth: full sign-in → key sync → sign-out", async () => {
  await withGoogleEnv(async () => {
    // 1. start: redirect to Google with Sheets scope + state cookie.
    const start = await app.request("/v1/auth/google/start?return=/settings", { headers: { host: "app.example" } });
    assert(start.status === 302, `start redirects: ${start.status}`);
    const loc = new URL(start.headers.get("location")!);
    assert(loc.hostname === "accounts.google.com", "google host");
    assert(loc.searchParams.get("client_id") === "test-client-id.apps.googleusercontent.com", "client id");
    assert(loc.searchParams.get("scope")!.includes("spreadsheets.readonly"), "sheets scope granted");
    assert(loc.searchParams.get("access_type") === "offline", "offline access for refresh tokens");
    const startCookies = cookiesOf(start);
    const state = startCookies["kono_oauth_state"];
    assert(state && loc.searchParams.get("state")!.startsWith(state), "state param bound to the cookie");

    // 2. callback with the bound state → session cookie + safe redirect.
    const cb = await app.request(
      `/v1/auth/google/callback?code=code-synthetic&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
      { headers: { host: "app.example", cookie: `kono_oauth_state=${state}` } },
    );
    assert(cb.status === 302, `callback redirects: ${cb.status} ${await cb.text()}`);
    assert(cb.headers.get("location") === "/settings", "returns to the requested page");
    const cbCookies = cookiesOf(cb);
    const sid = cbCookies[GOOGLE_SESSION_COOKIE];
    assert(sid && sid.length >= 32, "session cookie set");
    assert(/HttpOnly/i.test((cb.headers as any).getSetCookie().join(";")), "session cookie is HttpOnly");

    // 3. identity endpoints see the session.
    const authHeader = { host: "app.example", cookie: `${GOOGLE_SESSION_COOKIE}=${sid}` };
    const me = await app.request("/v1/auth/me", { headers: authHeader });
    const meData = await me.json();
    assert(meData.signed_in === true && meData.email === "tester@example.com", `identity: ${JSON.stringify(meData)}`);
    const status1 = await app.request("/v1/auth/google/status", { headers: authHeader });
    const statusData = await status1.json();
    assert(statusData.configured === true && statusData.signed_in === true, "status shows signed in");

    // 4. sync-keys: the sheet provisions the pool. Counts only in the reply.
    const sync = await app.request("/v1/auth/google/sync-keys", {
      method: "POST", headers: { ...authHeader, "content-type": "application/json" }, body: "{}",
    });
    const syncText = await sync.text();
    assert(sync.status === 200, `sync ok: ${sync.status} ${syncText}`);
    const syncData = JSON.parse(syncText);
    const or = syncData.providers.find((p: any) => p.provider === "openrouter");
    assert(or && or.added === 2 && or.total === 2, `openrouter provisioned: ${JSON.stringify(or)}`);
    const zl = syncData.providers.find((p: any) => p.provider === "zerolimitai");
    assert(zl && zl.added === 1 && zl.base_url === "https://www.zerolimitai.example/api/v1",
      `zerolimitai URL + key provisioned: ${JSON.stringify(zl)}`);
    assert(zl.model === "zl-model-1", `default model discovered from the endpoint: ${zl.model}`);
    const gr = syncData.providers.find((p: any) => p.provider === "groq");
    assert(gr && gr.added === 1, "groq provisioned");
    assert(syncData.non_llm.length >= 1, `VT tokens recognised non-llm: ${JSON.stringify(syncData.non_llm)}`);
    const bodyText = JSON.stringify(syncData);
    assert(!bodyText.includes("sk-or-v1-testkeyone") && !bodyText.includes("gsk_testkeygroq"),
      "no key value appears in the sync response");

    // 5. the pool really holds the keys (server-side, same process).
    assert(poolKeysFor("openrouter").includes("sk-or-v1-testkeyone000000"), "openrouter key in pool");
    assert(poolKeysFor("valtown").length === 0, "valtown never pooled for chat");
    const zlSpec = keyPoolProvider("zerolimitai")!;
    assert(poolBaseUrl(zlSpec) === "https://www.zerolimitai.example/api/v1", "base URL override live");
    assert(poolDefaultModel(zlSpec) === "zl-model-1", "model override live");
    const sheetCall = mockCalls.find((c) => c.url.includes("sheets.googleapis.com"));
    assert(sheetCall?.auth === "Bearer at-synthetic", "sheet read used the user's access token");

    // 6. sign-out kills the session.
    const out = await app.request("/v1/auth/google/logout", { method: "POST", headers: authHeader });
    assert(out.status === 200, "logout ok");
    const me2 = await app.request("/v1/auth/me", { headers: authHeader });
    assert((await me2.json()).signed_in === false, "session gone");
  });
});

Deno.test("google auth: state mismatch refused; sync without session refused", async () => {
  await withGoogleEnv(async () => {
    const cb = await app.request(
      "/v1/auth/google/callback?code=code-synthetic&state=forgedstate./x",
      { headers: { host: "app.example", cookie: "kono_oauth_state=otherstate" } },
    );
    assert(cb.status === 400, `forged state refused: ${cb.status}`);
    const sync = await app.request("/v1/auth/google/sync-keys", {
      method: "POST", headers: { host: "app.example", "content-type": "application/json" }, body: "{}",
    });
    assert(sync.status === 401, `sync requires sign-in: ${sync.status}`);
  });
});
