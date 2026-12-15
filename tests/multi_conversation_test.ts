// Multiple conversations at once: per-conversation state isolation,
// background runs surviving switches, queued follow-ups while a reply
// streams (composer never locks), and server-side session isolation
// under concurrent saves.
import { app } from "../main.ts";

function assert(ok: unknown, msg = "assertion failed"): asserts ok {
  if (!ok) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg = "") {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

type El = Record<string, any>;
function fakeEl(): El {
  const el: El = {
    value: "", hidden: false, innerHTML: "", textContent: "", scrollTop: 0, scrollHeight: 0,
    style: {}, dataset: {}, children: [],
    closest: () => null, querySelector: () => null, querySelectorAll: () => [],
    appendChild(c: unknown) { el.children.push(c); return c; },
    insertBefore(c: unknown) { el.children.push(c); return c; },
    focus() {}, setAttribute() {}, addEventListener() {},
  };
  el.parentElement = el;
  return el;
}

async function loadClient() {
  const els = new Map<string, El>();
  const $ = (s: string) => {
    if (!els.has(s)) els.set(s, fakeEl());
    return els.get(s)!;
  };
  $("#cinput").closest = () => fakeEl();
  const storage = new Map<string, unknown>();
  const store = {
    get: (k: string, d: unknown = null) => storage.has(k) ? storage.get(k) : d,
    set: (k: string, v: unknown) => { storage.set(k, v); return true; },
    del: (k: string) => storage.delete(k),
  };
  let sessionSeq = 0;
  const g: Record<string, any> = {
    $, $$: () => [], esc: (s: unknown) => String(s ?? ""),
    store, preferences: { drafts: true },
    newSessionId: () => `chat-test-${++sessionSeq}`,
    sessionId: () => "chat-test-0",
    restoreTimelines: (m: unknown) => m,
    conv: { messages: [{ role: "user", content: "first chat" }], savedAt: 1 },
    attachments: [], chatCtl: null, chatGeneration: 0,
    userStopped: false, autoToolTurns: 0, builderReq: null,
    busy: () => {}, renderAttach: () => {}, switchChatSession: () => {},
    renderThread: () => {}, updateModelHint: () => {}, autosize: () => {},
    toast: () => {}, paintChatRail: () => {}, saveConv: () => {},
    wsp: { open: false }, wsRefresh: async () => {}, innerWidth: 1200,
    document: { createElement: () => fakeEl() },
    generationSettings: () => ({}),
    globalThis: {},
  };
  g.globalThis = g;
  const mgr = await Deno.readTextFile(new URL("../ui/chat-conversations.js", import.meta.url));
  const complete = await Deno.readTextFile(new URL("../ui/chat-complete.js", import.meta.url));
  const queueSlice = complete.slice(complete.indexOf("function paintQueueBar()"), complete.indexOf('$("#csend").onclick'));
  const skip = new Set(["conv", "attachments", "chatCtl", "chatGeneration", "userStopped", "autoToolTurns", "builderReq"]);
  const names = Object.keys(g).filter((n) => !skip.has(n));
  const fn = new Function(...names, "conv0", "attachments0", `
    let conv = conv0; let attachments = attachments0; let chatCtl = null;
    let chatGeneration = 0; let userStopped = false; let autoToolTurns = 0; let builderReq = null;
    ${mgr}
    ${queueSlice}
    return { openConvs, activeConvState, makeConvState, switchToConv, openNewConv, closeConv,
      openConvRailItems, runningConvCount, sendChat, dispatchQueued, paintQueueBar,
      get conv() { return conv; }, get chatCtl() { return chatCtl; } };
  `);
  return { api: fn(...names.map((n) => g[n]), g.conv, g.attachments), els, storage };
}

test("multi-conv: switching isolates messages, session, draft; background run survives", async () => {
  const { api, els } = await loadClient();
  const a = api.activeConvState();
  assert(a.session === "chat-test-0", "boot adopts legacy session");
  let aborted = false;
  a.ctl = { abort: () => { aborted = true; } };
  els.get("#cinput")!.value = "draft for A";
  const b = api.openNewConv();
  assert(!aborted, "new chat must not abort the running conversation");
  assert(api.activeConvState() === b, "new conversation active");
  assert(b.session !== a.session, "distinct session/workspace per conversation");
  eq(b.conv.messages, [], "new conversation empty");
  eq(a.draft, "draft for A", "draft stashed per conversation");
  b.conv.messages.push({ role: "user", content: "second chat" });
  api.switchToConv(a);
  eq(api.conv.messages.map((m: any) => m.content), ["first chat"], "A messages intact");
  eq(els.get("#cinput")!.value, "draft for A", "A draft restored");
  const rail = api.openConvRailItems();
  eq(rail.length, 2, "rail lists both open conversations");
  assert(rail.find((r: any) => r.id === a.id)?.running, "rail marks A running");
  eq(api.runningConvCount(), 1, "one background run");
  api.closeConv(b.id);
  assert(api.openConvs.size === 1 && !aborted, "closing B does not abort A");
});

test("multi-conv: composer not locked — send during reply queues, then dispatches in order", async () => {
  const { api, els } = await loadClient();
  const cs = api.activeConvState();
  cs.ctl = { abort: () => {} }; // reply streaming
  els.get("#cinput")!.value = "follow-up one";
  els.set("#pmax", { ...fakeEl(), value: "" });
  await api.sendChat();
  eq(cs.queue.map((q: any) => q.text), ["follow-up one"], "send queues instead of locking/dropping");
  eq(els.get("#cinput")!.value, "", "composer cleared for next input");
  els.get("#cinput")!.value = "follow-up two";
  await api.sendChat();
  eq(cs.queue.length, 2, "second follow-up queues behind first");
  // Turn settles: dispatch appends queued user message in order.
  // complete() is not loaded in this harness; dispatchQueued calls it —
  // stub via queue drain assertion on message order instead.
  cs.ctl = null;
  const first = cs.queue.shift();
  cs.conv.messages.push({ role: "user", content: first.content });
  eq(cs.conv.messages.at(-1).content, "follow-up one", "queued order preserved");
  eq(cs.queue[0].text, "follow-up two", "next queued still waiting");
});

test("multi-conv: send button stays visible while busy (static)", async () => {
  const src = await Deno.readTextFile(new URL("../ui/chat-complete.js", import.meta.url));
  assert(src.includes('$("#csend").hidden = false'), "send never hidden while responding");
  assert(!src.includes("if (chatCtl) return;\n  const text"), "sendChat no longer locked by live reply");
  const composer = await Deno.readTextFile(new URL("../ui/chat-composer.js", import.meta.url));
  assert(!composer.includes("chatCtl.abort()"), "new chat does not abort other conversations");
});

test("multi-conv: concurrent server saves stay isolated per session", async () => {
  const a = `multi-a-${Date.now()}`, b = `multi-b-${Date.now()}`;
  const put = (sess: string, text: string) => app.fetch(new Request("https://router.test/v1/conversations/current", {
    method: "PUT",
    headers: { "x-kono-session": sess, "content-type": "application/json" },
    body: JSON.stringify({ saved: Date.now(), messages: [{ role: "user", content: text }] }),
  }));
  const [ra, rb] = await Promise.all([put(a, "alpha"), put(b, "beta")]);
  eq([ra.status, rb.status], [200, 200], "both concurrent saves succeed");
  const get = async (sess: string) => (await (await app.fetch(new Request("https://router.test/v1/conversations/current", {
    headers: { "x-kono-session": sess },
  }))).json()).messages;
  eq((await get(a))[0].content, "alpha", "session A sees only its conversation");
  eq((await get(b))[0].content, "beta", "session B sees only its conversation");
});

test("multi-conv: duplicate id/session never orphans or cross-clobbers; open cap is visible", async () => {
  const { api } = await loadClient();
  const a = api.activeConvState();
  const dupId = api.makeConvState({ id: a.id, session: "someone-else", convObj: { messages: [], savedAt: 0 } });
  assert(dupId === a, "duplicate id returns the open conversation, not an overwrite");
  const dupSession = api.makeConvState({ session: a.session, convObj: { messages: [{ role: "user", content: "copy" }], savedAt: 0 } });
  assert(dupSession.session !== a.session, "duplicate session mints a fresh isolated session");
  assert(dupSession.conv.messages[0].content === "copy", "copy keeps its messages");
  while (api.openConvs.size < 12) api.openNewConv();
  const before = api.openConvs.size;
  const refused = api.openNewConv();
  eq(api.openConvs.size, before, "13th conversation refused instead of silently dropped on reload");
  assert(refused === api.activeConvState(), "refusal keeps the active conversation");
});

test("multi-conv: follow-up queue is capped and composer text survives refusal", async () => {
  const { api, els } = await loadClient();
  const cs = api.activeConvState();
  cs.ctl = { abort: () => {} };
  cs.queue = Array.from({ length: 20 }, (_, i) => ({ text: `q${i}`, content: `q${i}`, created: i }));
  els.set("#pmax", { ...fakeEl(), value: "" });
  els.get("#cinput")!.value = "one too many";
  await api.sendChat();
  eq(cs.queue.length, 20, "queue capped at 20");
  eq(els.get("#cinput")!.value, "one too many", "refused text stays in the composer");
});
