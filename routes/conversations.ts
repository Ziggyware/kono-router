// routes/conversations.ts — server-side conversation persistence:
// the durable counterpart to the dashboard's localStorage chat, which
// silently dies at the browser quota. main.ts calls registerConversations()
// to register these routes.
//
// Storage is the shared `kv` from state.ts (real Deno KV in production,
// the in-memory shim where KV is unavailable — volatile there, but no
// worse than localStorage). Everything is scoped to the caller: the
// owner key is the sha256 of the session id, so one session's
// conversations are invisible to another.
//
//   ["kono_conversation_v1", owner, "current"]      { saved, messages }
//   ["kono_conversation_v1", owner, "lib", id]      { id, title, saved, session?, messages }
//   ["kono_conversation_v1", owner, "lib_index"]    [{ id, title, saved, count }]

import { honoApp, kv, kvDeleteMany, kvSetMany } from "../state.ts";
import { indexConversationMessages } from "../toolbox/rag-live.ts";
import { toolNamespace } from "../util.ts";

// deno-lint-ignore no-explicit-any
type Ctx = any;
// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

const CONV_KEY = "kono_conversation_v1";
const MAX_MESSAGES = 2000;
const MAX_BODY_BYTES = 5_000_000;
const MAX_SNAPSHOTS = 30;
const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "private, no-store" };
const MAX_TITLE_CHARS = 200;
const MAX_SAVED_SKEW_MS = 5 * 60_000;
const MAX_DEPTH = 64;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

// Identity: the dashboard's session id (x-kono-session, fallback
// x-session-id). Missing/empty → null, which every handler maps to 400.
async function ownerKey(c: Ctx): Promise<string | null> {
  const src = c.req.header("x-kono-session") || c.req.header("x-nokey-session") || c.req.header("x-session-id") || "";
  if (!src.trim() || src.length > 512) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(src));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Reads and validates a { saved, messages } body. Returns either the
// parsed payload or the error response to send. Byte size is checked on
// the raw text before parsing (content-length alone is not trustworthy),
// message shape after.
async function readPayload(c: Ctx): Promise<{ saved: number; messages: Json[]; raw: Json } | { error: Response }> {
  const raw = await c.req.raw.text().catch(() => "");
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return { error: json(413, { error: "too_large" }) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: json(400, { error: "invalid_messages" }) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: json(400, { error: "invalid_messages" }) };
  const body = parsed as Json;
  // saved is the stale-save ordering key: a far-future value would poison
  // the slot (every real autosave reads as stale forever), so bound it to
  // a small clock-skew window and require a sane epoch-ms integer.
  if (typeof body.saved !== "number" || !Number.isSafeInteger(body.saved) || body.saved < 0 || body.saved > Date.now() + MAX_SAVED_SKEW_MS) {
    return { error: json(400, { error: "invalid_saved" }) };
  }
  if (!Array.isArray(body.messages)) return { error: json(400, { error: "invalid_messages" }) };
  if (body.messages.length > MAX_MESSAGES) return { error: json(400, { error: "invalid_messages" }) };
  for (const m of body.messages) {
    if (!m || typeof m !== "object" || Array.isArray(m) || typeof (m as Json).role !== "string" || !(m as Json).role.trim() || (m as Json).role.length > 32) {
      return { error: json(400, { error: "invalid_messages" }) };
    }
  }
  // Deeply nested payloads stack-overflow downstream stringify/indexing;
  // reject past a generous depth with an iterative walk.
  const stack: Array<[unknown, number]> = [[body.messages, 0]];
  while (stack.length) {
    const [v, d] = stack.pop()!;
    if (d > MAX_DEPTH) return { error: json(400, { error: "invalid_messages" }) };
    if (Array.isArray(v)) for (const x of v) stack.push([x, d + 1]);
    else if (v && typeof v === "object") for (const x of Object.values(v as Json)) stack.push([x, d + 1]);
  }
  return { saved: body.saved, messages: body.messages as Json[], raw: body };
}

// Deno KV limits each value to 64 KiB. Publish immutable chunks before
// atomically swapping the small manifest; readers never see a partial write.
// Legacy unchunked records remain readable.
type Manifest = { chunkedConversation: true; generation: string; chunks: number; saved: number };
const CHUNK_BYTES = 30_000;
const chunkKey = (key: Deno.KvKey, generation: string, i: number): Deno.KvKey => [...key, "chunks", generation, i];
const MAX_CHUNKS = Math.ceil(MAX_BODY_BYTES / CHUNK_BYTES) + 8;
function isManifest(value: unknown): value is Manifest {
  if (!value || typeof value !== "object") return false;
  const m = value as Manifest;
  // A corrupt/hostile manifest must not fan out unbounded chunk reads/deletes.
  return m.chunkedConversation === true &&
    typeof m.generation === "string" && /^[0-9a-f-]{36}$/i.test(m.generation) &&
    Number.isSafeInteger(m.chunks) && m.chunks >= 1 && m.chunks <= MAX_CHUNKS &&
    typeof m.saved === "number" && Number.isFinite(m.saved);
}
async function removeChunks(key: Deno.KvKey, value: unknown) {
  if (isManifest(value)) await kvDeleteMany(Array.from({ length: value.chunks }, (_, i) => chunkKey(key, value.generation, i)));
}
async function readConversation(key: Deno.KvKey): Promise<Json | null> {
  // An old generation may be removed while a reader is fetching it. Retry
  // against the latest manifest in that case.
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = (await kv.get(key)).value;
    if (!isManifest(value)) return value as Json | null;
    const parts: Deno.KvEntryMaybe<unknown>[] = [];
    for (let i = 0; i < value.chunks; i += 10) {
      parts.push(...await kv.getMany(Array.from({ length: Math.min(10, value.chunks - i) }, (_, j) => chunkKey(key, value.generation, i + j))));
    }
    if (parts.every((part) => typeof part.value === "string")) {
      const bytes = parts.map((part) => Uint8Array.from(atob(part.value as string), (ch) => ch.charCodeAt(0)));
      const all = new Uint8Array(bytes.reduce((n, part) => n + part.length, 0));
      let offset = 0;
      for (const part of bytes) { all.set(part, offset); offset += part.length; }
      return JSON.parse(new TextDecoder().decode(all));
    }
  }
  throw new Error("Conversation storage is incomplete");
}
async function writeConversation(key: Deno.KvKey, value: Json): Promise<{ stored: boolean; saved: number }> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const manifest: Manifest = { chunkedConversation: true, generation: crypto.randomUUID(), chunks: Math.ceil(bytes.length / CHUNK_BYTES), saved: value.saved };
  try {
    await kvSetMany(Array.from({ length: manifest.chunks }, (_, i) => {
      const part = bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
      let binary = "";
      for (let j = 0; j < part.length; j += 0x8000) binary += String.fromCharCode(...part.subarray(j, j + 0x8000));
      return { key: chunkKey(key, manifest.generation, i), value: btoa(binary) };
    }));
    for (let attempt = 0; attempt < 50; attempt++) {
      const previous = await kv.get(key);
      // An older autosave must not overwrite a newer completed save.
      if (key.at(-1) === "current") {
        const old = previous.value as { saved?: number } | null;
        if (old && typeof old.saved === "number" && old.saved > value.saved) {
          await removeChunks(key, manifest);
          return { stored: false, saved: old.saved };
        }
      }
      const result = await kv.atomic().check(previous).set(key, manifest).commit();
      if (result.ok) { await removeChunks(key, previous.value); return { stored: true, saved: value.saved }; }
    }
    throw new Error("Conversation write contention; retry");
  } catch (e) {
    // Do not delete published chunks if cleanup of the old generation fails.
    const current = (await kv.get(key)).value;
    if (!isManifest(current) || current.generation !== manifest.generation) await removeChunks(key, manifest);
    throw e;
  }
}
async function deleteConversation(key: Deno.KvKey) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const previous = await kv.get(key);
    const result = await kv.atomic().check(previous).delete(key).commit();
    if (result.ok) { await removeChunks(key, previous.value); return; }
  }
  throw new Error("Conversation delete contention; retry");
}
// Delete only if the record is still the one the caller decided to evict:
// a concurrent re-create of the same id must not be deleted under it.
async function deleteConversationIfUnchanged(key: Deno.KvKey, entry: Deno.KvEntryMaybe<unknown>) {
  const result = await kv.atomic().check(entry).delete(key).commit();
  if (result.ok) await removeChunks(key, entry.value);
}

type LibIndexEntry = { id: string; title: string; saved: number; count: number };

function validIndex(v: unknown): LibIndexEntry[] {
  if (!Array.isArray(v)) return [];
  return v.filter((e): e is LibIndexEntry => !!e && typeof e === "object" &&
    typeof (e as LibIndexEntry).id === "string" && ID_RE.test((e as LibIndexEntry).id) &&
    typeof (e as LibIndexEntry).title === "string" &&
    typeof (e as LibIndexEntry).saved === "number" && Number.isFinite((e as LibIndexEntry).saved) &&
    typeof (e as LibIndexEntry).count === "number").slice(0, MAX_SNAPSHOTS);
}
async function readIndex(owner: string): Promise<LibIndexEntry[]> {
  return validIndex((await kv.get([CONV_KEY, owner, "lib_index"])).value);
}
// Index read-modify-write under CAS: concurrent creates/deletes used to
// lose each other's entries (12 parallel creates kept 2). mutate returns
// the next index plus snapshot ids evicted by that exact committed index.
async function mutateIndex(
  owner: string,
  mutate: (index: LibIndexEntry[]) => { index: LibIndexEntry[]; evict: string[] },
): Promise<string[]> {
  const key = [CONV_KEY, owner, "lib_index"];
  for (let attempt = 0; attempt < 50; attempt++) {
    const entry = await kv.get(key);
    const { index, evict } = mutate(validIndex(entry.value));
    const result = await kv.atomic().check(entry).set(key, index).commit();
    if (result.ok) return evict;
  }
  throw new Error("Conversation index contention; retry");
}

export function registerConversations() {
  // Storage failures are a retryable 503 JSON, never an unhandled HTML 500.
  const guard = (fn: (c: Ctx) => Promise<Response>) => async (c: Ctx) => {
    try { return await fn(c); }
    catch { return json(503, { error: "storage_unavailable", retryable: true }); }
  };
  // The live conversation: one slot per session, overwritten wholesale.
  honoApp.get("/v1/conversations/current", guard(async (c) => {
    const owner = await ownerKey(c);
    if (!owner) return json(400, { error: "missing_session" });
    const stored = await readConversation([CONV_KEY, owner, "current"]);
    // Empty slot is a normal state (fresh session), not an error:
    // 200 {saved:0,messages:[]} keeps a console 404 — and any client
    // error/retry path keyed on it — out of every first boot.
    if (!stored) return json(200, { saved: 0, messages: [] });
    return json(200, { saved: stored.saved, messages: stored.messages });
  }));

  honoApp.put("/v1/conversations/current", guard(async (c) => {
    const owner = await ownerKey(c);
    if (!owner) return json(400, { error: "missing_session" });
    const payload = await readPayload(c);
    if ("error" in payload) return payload.error;
    const result = await writeConversation([CONV_KEY, owner, "current"], { saved: payload.saved, messages: payload.messages });
    if (!result.stored) return json(200, { ok: true, saved: result.saved, stale: true });
    // Index new messages as they become available (incremental:
    // already-seen messages are skipped inside; never blocks the save).
    void Promise.resolve(indexConversationMessages({
      namespace: toolNamespace(c),
      ownerHash: owner,
      conversationId: "current",
      messages: payload.messages,
    })).catch(() => {});
    return json(200, { ok: true, saved: payload.saved });
  }));

  // The library: named snapshots of conversations, newest index first.
  honoApp.get("/v1/conversations", guard(async (c) => {
    const owner = await ownerKey(c);
    if (!owner) return json(400, { error: "missing_session" });
    return json(200, { items: await readIndex(owner) });
  }));

  honoApp.post("/v1/conversations", guard(async (c) => {
    const owner = await ownerKey(c);
    if (!owner) return json(400, { error: "missing_session" });
    const payload = await readPayload(c);
    if ("error" in payload) return payload.error;
    const raw = payload.raw;
    if (raw.id !== undefined && (typeof raw.id !== "string" || !ID_RE.test(raw.id))) {
      return json(400, { error: "invalid_id" });
    }
    const id = typeof raw.id === "string" && raw.id ? raw.id : "c" + Date.now().toString(36) + crypto.randomUUID().slice(0, 8);
    const title = (typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "Conversation").slice(0, MAX_TITLE_CHARS);
    const snapshot: Json = { id, title, saved: payload.saved, messages: payload.messages };
    if (typeof raw.session === "string" && raw.session && raw.session.length <= 256) snapshot.session = raw.session;
    await writeConversation([CONV_KEY, owner, "lib", id], snapshot);
    // Capture existing snapshots' versionstamps BEFORE committing the
    // index, so the post-commit eviction delete cannot kill a concurrent
    // re-create of an evicted id (uncaptured ids are orphaned, not deleted).
    const before = await readIndex(owner);
    const captured = new Map(await Promise.all(before.map(async (e) =>
      [e.id, await kv.get([CONV_KEY, owner, "lib", e.id])] as const)));
    const evict = await mutateIndex(owner, (index) => {
      const next = index.filter((e) => e.id !== id);
      next.unshift({ id, title, saved: payload.saved, count: payload.messages.length });
      if (next.length <= MAX_SNAPSHOTS) return { index: next, evict: [] };
      const bySaved = [...next].sort((a, b) => a.saved - b.saved);
      const evictIds = bySaved.slice(0, next.length - MAX_SNAPSHOTS).map((e) => e.id);
      const drop = new Set(evictIds);
      return { index: next.filter((e) => !drop.has(e.id)), evict: evictIds };
    });
    for (const evictId of evict) {
      if (evictId === id) continue;
      const entry = captured.get(evictId);
      if (entry) await deleteConversationIfUnchanged([CONV_KEY, owner, "lib", evictId], entry);
    }
    void Promise.resolve(indexConversationMessages({
      namespace: toolNamespace(c),
      ownerHash: owner,
      conversationId: id,
      messages: payload.messages,
    })).catch(() => {});
    return json(200, { ok: true, id });
  }));

  honoApp.get("/v1/conversations/:id", guard(async (c) => {
    const owner = await ownerKey(c);
    if (!owner) return json(400, { error: "missing_session" });
    const id = c.req.param("id");
    if (!ID_RE.test(id)) return json(400, { error: "invalid_id" });
    const stored = await readConversation([CONV_KEY, owner, "lib", id]);
    if (!stored) return json(404, { error: "not_found" });
    return json(200, stored);
  }));

  honoApp.delete("/v1/conversations/:id", guard(async (c) => {
    const owner = await ownerKey(c);
    if (!owner) return json(400, { error: "missing_session" });
    const id = c.req.param("id");
    if (!ID_RE.test(id)) return json(400, { error: "invalid_id" });
    // Index first (CAS), then the snapshot only if unchanged since capture:
    // a concurrent re-create of the same id survives the delete.
    const key = [CONV_KEY, owner, "lib", id];
    const entry = await kv.get(key);
    await mutateIndex(owner, (index) => ({ index: index.filter((e) => e.id !== id), evict: [] }));
    await deleteConversationIfUnchanged(key, entry);
    return json(200, { ok: true });
  }));
}
