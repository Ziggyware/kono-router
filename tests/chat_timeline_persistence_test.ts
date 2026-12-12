import { readUiBundle } from "./ui_src.ts";

function assert(ok: unknown, msg = "assertion failed"): asserts ok { if (!ok) throw new Error(msg); }
const eq = (a: unknown, b: unknown, msg = "not deep-equal") => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);

// Loads ui/chat-persistence.js as a classic script with stubbed browser
// globals, exposing the persistence API. The file hydrates conv.messages at
// load (boot path), exactly as it does in the dashboard.
function loadPersistence(source: string, conv: { messages: unknown[]; savedAt?: number }) {
  const saved: unknown[] = [];
  const store = {
    get: (_k: string, dflt: unknown) => dflt,
    set: (_k: string, v: unknown) => { saved.push(v); return true; },
  };
  const api = new Function(
    "conv", "store", "addEventListener", "document", "setTimeout", "clearTimeout", "fetch",
    "toast", "apiBase", "headers", "req", "renderThread", "updateModelHint", "sessionId",
    "messageCreated", "netNote",
    `${source}\n; return { persistedConv, restoreTimeline, restoreTimelines, saveConv };`,
  )(
    conv, store, () => {}, { addEventListener: () => {} }, () => 0, () => {},
    async () => { throw new Error("no fetch in tests"); },
    () => {}, () => "", () => ({}), async () => { throw new Error("no req in tests"); },
    () => {}, () => {}, () => "test-session",
    (m: { _m?: { created?: number } }) => (typeof m?._m?.created === "number" ? m._m.created : null),
    (e: unknown) => String(e),
  ) as {
    persistedConv: (lean?: boolean) => { savedAt: number; messages: Array<Record<string, unknown>> };
    restoreTimeline: (m: unknown) => unknown;
    restoreTimelines: (messages: unknown) => unknown;
    saveConv: () => void;
  };
  return { api, saved, store };
}

type Msg = Record<string, any>;

/** A live assistant turn: full toolRoundDisplay-style executed entries plus phases. */
function liveAssistantMessage(): Msg {
  return {
    role: "assistant",
    content: "Done.",
    tool_calls: [
      { id: "c1", type: "function", function: { name: "fs_read", arguments: '{"path":"index.html"}' } },
      { id: "c2", type: "function", function: { name: "fs_write", arguments: '{"path":"out.txt","content":"x"}' } },
    ],
    _m: {
      created: 1796000000000,
      trace: "abc123",
      communications: [
        { label: "Connecting to router", seconds: 0 },
        { label: "Routing · 2 attempts", seconds: 1 },
        { label: "Running tool round 1: fs_read, fs_write", seconds: 2 },
      ],
      executed: [
        { id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 42, repaired: false, status: "completed", arguments: '{"path":"index.html"}', result: '{"content":"<html>"}', assistant_content: "I will inspect the file." },
        { id: "c2", name: "fs_write", tool: "fs_write", round: 1, ok: false, ms: 0, repaired: false, status: "failed", error: "denied", arguments: '{"path":"out.txt"}', result: '{"error":"denied"}' },
        { id: "c3", name: "fs_list", tool: "fs_list", ok: true, status: "completed" },
      ],
    },
  };
}

Deno.test("timeline round-trips through save and load with timing only, no duplication", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const conv = {
    messages: [
      { role: "user", content: "read it" },
      liveAssistantMessage(),
      { role: "tool", tool_call_id: "c1", name: "fs_read", content: '{"content":"<html>"}' },
    ],
    savedAt: 0,
  };
  const { api } = loadPersistence(source, conv);
  const saved = api.persistedConv();
  const am = saved.messages[1] as Msg;
  const tl = am._m.timeline as Msg;
  assert(tl, "assistant message must persist _m.timeline");
  eq(tl.communications, conv.messages[1]._m.communications, "communications persist as recorded");
  assert(tl.executed.length === 3, `expected 3 timing rows, got ${tl.executed.length}`);
  // Timing-only: exactly id/ms/ok/status/round — no args, results, names, errors.
  const allowed = new Set(["id", "ms", "ok", "status", "round"]);
  for (const e of tl.executed) {
    assert(Object.keys(e).every((k) => allowed.has(k)), `timing row carries extra keys: ${Object.keys(e).join(",")}`);
    assert(!("arguments" in e || "result" in e || "assistant_content" in e || "name" in e || "tool" in e || "error" in e));
  }
  eq(Object.keys(tl.executed[0]).sort(), ["id", "ms", "ok", "round", "status"], "full row has all five keys");
  eq([tl.executed[0].id, tl.executed[0].ms, tl.executed[0].ok, tl.executed[0].status, tl.executed[0].round], ["c1", 42, true, "completed", 1]);
  eq([tl.executed[1].id, tl.executed[1].ms, tl.executed[1].ok, tl.executed[1].status], ["c2", 0, false, "failed"], "replayed/failed call keeps its fake ms:0");
  eq([tl.executed[2].id, tl.executed[2].ms, tl.executed[2].ok, tl.executed[2].status], ["c3", null, true, "completed"], "call without a measurement persists ms:null, never invented");
  assert(!("round" in tl.executed[2]), "round is omitted when the live entry has none");
  // Existing fields survive alongside the timeline.
  assert(am._m.created === 1796000000000 && am._m.trace === "abc123");

  // Load: a fresh conversation built from the saved payload hydrates at boot.
  const conv2 = { messages: JSON.parse(JSON.stringify(saved.messages)), savedAt: 0 };
  const { api: api2 } = loadPersistence(source, conv2);
  const loaded = conv2.messages[1] as Msg;
  eq(loaded._m.communications, conv.messages[1]._m.communications, "load restores communications onto _m");
  eq(loaded._m.executed, tl.executed, "load restores the executed timing summary onto _m");
  // Second save: identical timeline, nothing duplicated, nothing replayed.
  const saved2 = api2.persistedConv();
  eq((saved2.messages[1] as Msg)._m.timeline, tl, "save→load→save is idempotent");
  eq((api.persistedConv().messages[1] as Msg)._m.timeline, tl, "saving the live turn twice is idempotent");
});

Deno.test("old payloads without a timeline load exactly as before", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const old = {
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello", _m: { created: 1796000000000, trace: "t1" } },
      { role: "assistant", content: "no meta at all" },
    ],
    savedAt: 0,
  };
  const { api } = loadPersistence(source, JSON.parse(JSON.stringify(old)));
  const saved = api.persistedConv();
  assert(!("timeline" in ((saved.messages[1] as Msg)._m ?? {})), "no timeline invented for an old payload");
  assert(!("_m" in (saved.messages[2] as Msg)), "message without _m stays without _m");
  // Restore is a no-op on old payloads and never crashes on missing fields.
  const m = { role: "assistant", content: "x", _m: { created: 1 } };
  eq(api.restoreTimeline(m), m, "restore leaves a timeline-less message untouched");
  eq(api.restoreTimeline(null), null);
  eq(api.restoreTimeline(undefined), undefined);
  eq(api.restoreTimeline("not an object"), "not an object");
  eq(api.restoreTimelines(null), null);
  eq(api.restoreTimelines("nope"), "nope");
});

Deno.test("caps unchanged: 4000-char args/content caps still apply with a timeline present", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const big = "x".repeat(5000);
  const conv = {
    messages: [
      { role: "assistant", content: "c", tool_calls: [{ id: "c1", type: "function", function: { name: "fs_write", arguments: JSON.stringify({ path: "a", content: big }) } }], _m: { communications: [{ label: "Running tool round 1", seconds: 0 }], executed: [{ id: "c1", name: "fs_write", ok: true, ms: 7, status: "completed", round: 1, arguments: big, result: big }] } },
      { role: "tool", tool_call_id: "c1", name: "fs_write", content: big },
    ],
    savedAt: 0,
  };
  const { api } = loadPersistence(source, conv);
  const saved = api.persistedConv();
  const am = saved.messages[0] as Msg;
  const args = JSON.parse(am.tool_calls[0].function.arguments) as Msg;
  assert(args.content.length === 4000 + "…[trimmed for storage]".length, "oversized arg values are still capped");
  assert((saved.messages[1] as Msg).content.length === 4000 + "…[trimmed for storage]".length, "oversized tool results are still capped");
  assert(am._m.timeline.executed[0].ms === 7 && !("arguments" in am._m.timeline.executed[0]) && !("result" in am._m.timeline.executed[0]), "timeline stays timing-only under the caps");
});

Deno.test("communications cap 200 enforced at save", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const comms = Array.from({ length: 250 }, (_, i) => ({ label: `phase ${i}`, seconds: i }));
  const conv = { messages: [{ role: "assistant", content: "c", _m: { communications: comms } }], savedAt: 0 };
  const { api } = loadPersistence(source, conv);
  const saved = api.persistedConv();
  const tl = (saved.messages[0] as Msg)._m.timeline as Msg;
  assert(tl.communications.length === 200, `expected 200 persisted phases, got ${tl.communications.length}`);
  assert(tl.communications[0].label === "phase 0" && tl.communications[199].label === "phase 199");
});

Deno.test("stored timeline is carried forward when live fields are absent (library/import path)", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  // A message loaded through a path that does not hydrate (library open):
  // _m.timeline survived the JSON copy, but _m.communications/_m.executed are unset.
  const storedTl = {
    communications: [{ label: "Connecting to router", seconds: 0 }],
    executed: [{ id: "c1", ms: 42, ok: true, status: "completed", round: 1 }],
  };
  const conv = { messages: [{ role: "assistant", content: "old turn", _m: { timeline: JSON.parse(JSON.stringify(storedTl)) } }], savedAt: 0 };
  const { api, saved } = loadPersistence(source, conv);
  // saveConv hydrates the in-memory turn first, so the following render sees it.
  api.saveConv();
  eq((conv.messages[0] as Msg)._m.communications, storedTl.communications, "save hydrates communications for render");
  eq((conv.messages[0] as Msg)._m.executed, storedTl.executed, "save hydrates executed timing for render");
  const copy = saved.at(-1) as { messages: Array<Msg> };
  eq(copy.messages[0]._m.timeline, storedTl, "next save keeps the stored timeline instead of dropping it");
  // A second save after hydration still yields the identical timeline.
  api.saveConv();
  eq((saved.at(-1) as { messages: Array<Msg> }).messages[0]._m.timeline, storedTl, "hydrated re-save is idempotent");
});

Deno.test("live timeline data wins over a stored timeline; restore never clobbers live fields", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const conv = {
    messages: [{
      role: "assistant", content: "c",
      _m: {
        communications: [{ label: "live phase", seconds: 9 }],
        executed: [{ id: "live", name: "fs_read", ok: true, ms: 5, status: "completed", round: 2 }],
        timeline: {
          communications: [{ label: "stale phase", seconds: 0 }],
          executed: [{ id: "stale", ms: 1, ok: true, status: "completed", round: 1 }],
        },
      },
    }],
    savedAt: 0,
  };
  const { api } = loadPersistence(source, conv);
  const saved = api.persistedConv();
  const tl = (saved.messages[0] as Msg)._m.timeline as Msg;
  eq(tl.communications, [{ label: "live phase", seconds: 9 }], "live communications win");
  eq(tl.executed[0].id, "live", "live executed wins");
  // Restore likewise leaves live fields alone.
  const m = JSON.parse(JSON.stringify(conv.messages[0])) as Msg;
  api.restoreTimeline(m);
  eq(m._m.communications, [{ label: "live phase", seconds: 9 }], "restore keeps live communications");
  eq(m._m.executed[0].id, "live", "restore keeps live executed");
});

Deno.test("server conversation store passes _m.timeline through verbatim (no field filtering)", async () => {
  const src = await Deno.readTextFile(new URL("../routes/conversations.ts", import.meta.url));
  assert(!src.includes("timeline"), "server must not special-case the timeline field");
  assert(src.includes("{ saved: payload.saved, messages: payload.messages }"), "PUT stores the client payload verbatim");
  assert(src.includes("return json(200, { saved: stored.saved, messages: stored.messages })"), "GET returns the stored messages verbatim");
  assert(src.includes('typeof (m as Json).role !== "string"'), "only validation is that each message has a string role");
});

// ---- streaming addendum: display renders live from memory, never waits on a save ----
const escHtml = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const textOfStub = (c: unknown) => typeof c === "string" ? c : Array.isArray(c) ? (c as Array<{ type?: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") : "";

// ---- MiniDOM (copied from tests/chat_transcript_timeline_test.ts) ----
// paint() now renders through paintTimeline, which builds its card by
// parsing HTML strings (tlCreateNodeFromHtml) and updating keyed nodes in
// place — the old FakeEl (string-only innerHTML, no parser) cannot host it.
// This minimal DOM parses innerHTML, matches selectors, and serializes
// outerHTML deterministically, which is what the streaming test observes.
const decodeEntities = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

class MiniClassList {
  set = new Set<string>();
  constructor(private el: MiniEl) {}
  add(...names: string[]) { for (const n of names) this.set.add(n); this.sync(); }
  remove(...names: string[]) { for (const n of names) this.set.delete(n); this.sync(); }
  toggle(name: string, force?: boolean) {
    const on = force !== undefined ? force : !this.set.has(name);
    if (on) this.set.add(name); else this.set.delete(name);
    this.sync();
    return on;
  }
  contains(name: string) { return this.set.has(name); }
  private sync() { this.el.attrs.set("class", [...this.set].join(" ")); }
}
class MiniEl {
  tagName: string;
  children: MiniEl[] = [];
  parentNode: MiniEl | null = null;
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  classList: MiniClassList;
  hidden = false;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  private _text: string | null = null;
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  constructor(tag: string) {
    this.tagName = tag === "#text" ? "#text" : tag.toUpperCase();
    this.classList = new MiniClassList(this);
  }
  get parentElement(): MiniEl | null { return this.parentNode && this.parentNode.tagName !== "#text" ? this.parentNode : null; }
  get firstElementChild(): MiniEl | null { return this.children.find((c) => c.tagName !== "#text") ?? null; }
  get nextElementSibling(): MiniEl | null {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.children.filter((c) => c.tagName !== "#text");
    return sibs[sibs.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    if (this.tagName === "#text") return this._text ?? "";
    if (this.children.length) return this.children.map((c) => c.textContent).join("");
    return this._text ?? "";
  }
  set textContent(v: string) { this.children = []; this._text = String(v ?? ""); }
  get innerHTML() { return this.children.map((c) => c.outerHTML).join(""); }
  set innerHTML(html: string) { this.children = []; this._text = null; parseHtml(html, this); }
  get outerHTML(): string {
    if (this.tagName === "#text") return this._text ?? "";
    const attrs = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`).join("");
    return `<${this.tagName.toLowerCase()}${attrs}>${this.children.map((c) => c.outerHTML).join("")}</${this.tagName.toLowerCase()}>`;
  }
  get className() { return [...this.classList.set].join(" "); }
  set className(v: string) {
    this.classList.set = new Set(String(v ?? "").split(/\s+/).filter(Boolean));
    this.attrs.set("class", this.className);
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === "class") this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean));
    if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    if (k === "hidden") this.hidden = true;
  }
  getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === "hidden") this.hidden = false;
    if (k === "class") this.classList.set.clear();
  }
  appendChild(child: MiniEl) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child: MiniEl, ref: MiniEl | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
    return child;
  }
  removeChild(child: MiniEl) {
    const at = this.children.indexOf(child);
    if (at >= 0) this.children.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  remove() { this.parentNode?.removeChild(this); }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, event: unknown) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
  querySelector(sel: string): MiniEl | null { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel: string): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (el: MiniEl) => {
      for (const c of el.children) {
        if (c.tagName !== "#text" && matchesSelector(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  closest(sel: string): MiniEl | null {
    let el: MiniEl | null = this;
    while (el) { if (el.tagName !== "#text" && matchesSelector(el, sel)) return el; el = el.parentNode; }
    return null;
  }
  matches(sel: string) { return matchesSelector(this, sel); }
}

function parseCompound(compound: string): { tag?: string; id?: string; classes: string[]; attrs: Array<[string, string | null]> } {
  const out: { tag?: string; id?: string; classes: string[]; attrs: Array<[string, string | null]> } = { classes: [], attrs: [] };
  const re = /(^[a-zA-Z][a-zA-Z0-9]*)|^\*|#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]/y;
  let m: RegExpExecArray | null;
  let rest = compound;
  while (rest) {
    re.lastIndex = 0;
    m = re.exec(rest);
    if (!m) break;
    if (m[1]) out.tag = m[1].toUpperCase();
    else if (m[2]) out.id = m[2];
    else if (m[3]) out.classes.push(m[3]);
    else if (m[4]) out.attrs.push([m[4], m[5] ?? m[6] ?? null]);
    rest = rest.slice(m[0].length);
  }
  return out;
}
function matchesCompound(el: MiniEl, compound: string): boolean {
  const c = parseCompound(compound);
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && el.getAttribute("id") !== c.id) return false;
  for (const cls of c.classes) if (!el.classList.contains(cls)) return false;
  for (const [k, v] of c.attrs) {
    if (!el.hasAttribute(k)) return false;
    if (v !== null && el.getAttribute(k) !== v) return false;
  }
  return true;
}
function matchesSelector(el: MiniEl, selector: string): boolean {
  for (const group of selector.split(",")) {
    const tokens = group.trim().match(/[^>\s]+|>/g) ?? [];
    // Walk right-to-left: [compound, combinator-to-left...]
    let current: MiniEl | null = el;
    let i = tokens.length - 1;
    if (!matchesCompound(current, tokens[i])) continue;
    i--;
    let ok = true;
    while (i >= 0) {
      const combinator = tokens[i] === ">" ? ">" : " ";
      if (tokens[i] === ">") i--;
      const compound = tokens[i];
      if (combinator === ">") {
        current = current!.parentElement;
        if (!current || !matchesCompound(current, compound)) { ok = false; break; }
      } else {
        let found: MiniEl | null = null;
        let up: MiniEl | null = current!.parentElement;
        while (up) { if (matchesCompound(up, compound)) { found = up; break; } up = up.parentElement; }
        if (!found) { ok = false; break; }
        current = found;
      }
      i--;
    }
    if (ok) return true;
  }
  return false;
}
function parseHtml(html: string, parent: MiniEl) {
  const stack: MiniEl[] = [parent];
  const re = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tok = m[0];
    if (tok.startsWith("<!--")) continue;
    if (tok.startsWith("</")) { if (stack.length > 1) stack.pop(); continue; }
    if (tok.startsWith("<")) {
      const inner = tok.slice(1, -1).trim();
      const selfClose = inner.endsWith("/");
      const parts = inner.replace(/\/$/, "").trim().match(/^([a-zA-Z][a-zA-Z0-9]*)\s*(.*)$/);
      if (!parts) continue;
      const el = new MiniEl(parts[1]);
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(parts[2]))) el.setAttribute(am[1], decodeEntities(am[2] ?? am[3] ?? am[4] ?? ""));
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
      continue;
    }
    const text = decodeEntities(tok);
    if (text) {
      const node = new MiniEl("#text");
      node.textContent = text;
      stack[stack.length - 1].appendChild(node);
    }
  }
}
/** A message card as msgEl builds it, before paint() fills it in. */
function miniMessageEl(): MiniEl {
  const article = new MiniEl("article");
  for (const cls of ["meta", "md", "tcalls", "foot"]) {
    const child = new MiniEl("div");
    child.className = cls;
    article.appendChild(child);
  }
  return article;
}

Deno.test("timeline displays live from memory and a mid-stream save leaves it unchanged", async () => {
  const persistSrc = await readUiBundle("ui/chat-persistence");
  const renderSrc = await readUiBundle("ui/chat-render");
  const deadlinesSrc = await Deno.readTextFile(new URL("../ui/chat-deadlines.js", import.meta.url));

  // A turn mid-stream: live, phases arriving, tool round finished, reader
  // has opened the tool group and the first call row.
  const m: Msg = {
    role: "assistant",
    content: "Reading the file now.",
    tool_calls: [
      { id: "c1", type: "function", function: { name: "fs_read", arguments: '{"path":"index.html"}' } },
      { id: "c2", type: "function", function: { name: "fs_write", arguments: '{"path":"out.txt","content":"x"}' } },
    ],
    _m: {
      live: true,
      activity: { phase: "Connecting to router", started: 1000, progressAt: 1000, signalAt: 1000, buffered: false },
      communications: [],
      executed: [],
      rounds: 0,
      tcOpen: true,
      tcRows: { c1: true, c2: false },
    },
  };
  const conv = {
    messages: [
      { role: "user", content: "read it" },
      m,
      { role: "tool", tool_call_id: "c1", name: "fs_read", content: '{"content":"<html>"}' },
    ],
    savedAt: 0,
  };
  const { api, saved } = loadPersistence(persistSrc, conv);

  // Progress events, exactly as the live loop records them (chat-deadlines.js).
  const ChatDeadlineView = new Function(`${deadlinesSrc}; return ChatDeadlineView;`)() as {
    record: (meta: Record<string, unknown>, label: string, now: number) => void;
  };
  const k = m._m as Record<string, unknown> & { activity: { started: number } };
  ChatDeadlineView.record(k, "Connecting to router", 1000);
  ChatDeadlineView.record(k, "Routing · 2 attempts", 2100);
  ChatDeadlineView.record(k, "Running tool round 1: fs_read, fs_write", 3400);
  ChatDeadlineView.record(k, "Running tool round 1: fs_read, fs_write", 3500); // repeat label: deduped
  eq(k.communications, [
    { label: "Connecting to router", seconds: 0 },
    { label: "Routing · 2 attempts", seconds: 1 },
    { label: "Running tool round 1: fs_read, fs_write", seconds: 2 },
  ], "phases accumulate in memory as they arrive");

  // Tool-round frames, exactly as the stream handler stores them (chat-complete.js).
  (k.executed as unknown[]).push(
    { id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 42, status: "completed", arguments: '{"path":"index.html"}', result: '{"content":"<html>"}' },
    { id: "c2", name: "fs_write", tool: "fs_write", round: 1, ok: false, ms: 0, status: "failed", error: "denied", arguments: '{"path":"out.txt"}', result: '{"error":"denied"}' },
  );
  k.rounds = 1;

  // Real render slices: paint() from chat-render.js plus the slices it
  // calls into — tool calls, timeline diff, and the transcript timeline
  // (paintTimeline, which replaced the old .chat-communications markup).
  // Combined into one vm function, as in tests/chat_transcript_timeline_test.ts,
  // so paint() sees the real timeline renderer.
  const toolStart = renderSrc.indexOf("// ---- tool calls (nested under the response) ----");
  const toolEnd = renderSrc.indexOf("// ---- end tool calls ----", toolStart);
  const diffStart = renderSrc.indexOf("// ---- timeline diff ----");
  const diffEnd = renderSrc.indexOf("// ---- end timeline diff ----", diffStart);
  const tlStart = renderSrc.indexOf("// ---- transcript timeline ----");
  const tlEnd = renderSrc.indexOf("// ---- end transcript timeline ----", tlStart);
  const paintStart = renderSrc.indexOf("function paint(el, m, i) {");
  const paintEnd = renderSrc.indexOf("function renderThread()", paintStart);
  assert(toolStart > 0 && toolEnd > toolStart, "tool render slice markers must exist");
  assert(diffStart > 0 && diffEnd > diffStart, "timeline diff slice markers must exist");
  assert(tlStart > 0 && tlEnd > tlStart, "transcript timeline slice markers must exist");
  assert(paintStart > 0 && paintEnd > paintStart, "paint() must exist in the render bundle");
  const prefs = { communicationLog: true };
  // Fixed clock: activity.started is 1000, so the live-thought elapsed label is deterministic.
  const clock = { now: 1000 };
  const msReal = (n: unknown) => !Number.isFinite(n as number) ? "—" : (n as number) >= 1000 ? ((n as number) / 1000).toFixed(2) + "s" : (n as number).toFixed(0) + "ms";
  const fReal = (n: number, d = 0) => Number.isFinite(n) ? n.toFixed(d) : "—";
  const kfmtReal = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
  const paint = new Function(
    "conv", "document", "$", "esc", "ms", "f", "kfmt", "textOf", "preferences", "performance", "renderMd", "chatActivityText", "rsSet", "rsRender",
    `${renderSrc.slice(toolStart, toolEnd)}\n${renderSrc.slice(diffStart, diffEnd)}\n${renderSrc.slice(tlStart, tlEnd)}\n${renderSrc.slice(paintStart, paintEnd)}; return paint;`,
  )(
    conv,
    { createElement: (tag: string) => new MiniEl(tag) },
    (s: string, r?: MiniEl) => r?.querySelector(s) ?? null,
    escHtml, msReal, fReal, kfmtReal, textOfStub, prefs,
    { now: () => clock.now },
    (el: MiniEl, text: string) => { el.innerHTML = text; },
    () => "working", () => {}, () => {},
  ) as (el: MiniEl, m: unknown, i: number) => void;

  const render = () => {
    const article = miniMessageEl();
    paint(article, m, 1);
    const card = article.querySelector(".tl-card");
    const thoughtBtn = article.querySelector('[data-tl-key="thought:0"]');
    const roundBtn = article.querySelector('[data-tl-key="round:1"]');
    const tcalls = article.querySelector(".tcalls");
    return {
      cardHtml: card?.outerHTML ?? "",
      thoughtOpen: thoughtBtn?.getAttribute("aria-expanded") === "true",
      roundOpen: roundBtn?.getAttribute("aria-expanded") === "true",
      roundBodyHidden: (roundBtn?.nextElementSibling as MiniEl | null)?.hidden ?? true,
      toolsHtml: tcalls?.innerHTML ?? "",
    };
  };

  // 1. Render from memory with NO save having occurred.
  const savesBefore = saved.length;
  assert(savesBefore === 0, "no save has happened yet");
  assert(!("timeline" in ((m._m as Msg) ?? {})), "nothing persisted yet");
  const before = render();
  assert(before.cardHtml.includes('<div class="tl-card">'), `timeline card renders live: ${before.cardHtml.slice(0, 200)}`);
  assert(before.cardHtml.includes("Thought for 2 seconds"), "closed thought row labels its duration");
  assert(before.cardHtml.includes("Connecting to router") && before.cardHtml.includes("Routing · 2 attempts"), "thought lines render live");
  assert(before.cardHtml.includes("Ran commands") && before.cardHtml.includes("fs_read, fs_write"), "commands row renders live with its tool names");
  assert(before.cardHtml.includes("Used fs_read") && before.cardHtml.includes("Used fs_write"), "per-call rows render live");
  assert(before.cardHtml.includes("42ms"), "finished call shows its duration");
  assert(before.cardHtml.includes("✗"), "failed call is marked");
  assert(!before.thoughtOpen, "finished thought row is folded");
  assert(before.roundOpen, "live commands row is open while streaming");
  assert(!before.roundBodyHidden, "live commands body is visible");
  assert(before.toolsHtml.includes("2 tool calls") && before.toolsHtml.includes("fs_read") && before.toolsHtml.includes("fs_write"), "tool rows render live");
  assert(/<details class="tc-group"[^>]* open/.test(before.toolsHtml), "reader-opened tool group stays open");
  assert(/<details class="tc" data-tc="c1"[^>]* open/.test(before.toolsHtml), "reader-opened call row stays open");
  assert(!/<details class="tc" data-tc="c2"[^>]* open/.test(before.toolsHtml), "reader-closed call row stays closed");
  const liveSnapshot = JSON.stringify({ c: m._m.communications, e: m._m.executed, o: m._m.tcOpen, r: m._m.tcRows });

  // 2. A save mid-stream (debounced PUT never fires in the harness) must not
  // reset, blank, or rebuild the displayed timeline.
  api.saveConv();
  assert(saved.length === savesBefore + 1, "the mid-stream save ran");
  const savedTl = (saved[0] as { messages: Array<Msg> }).messages[1]._m.timeline as Msg;
  assert(savedTl.executed.length === 2 && savedTl.communications.length === 3, "save persisted the live timeline");
  eq(JSON.stringify({ c: m._m.communications, e: m._m.executed, o: m._m.tcOpen, r: m._m.tcRows }), liveSnapshot, "save did not mutate the live display state");
  const after = render();
  eq(after.cardHtml, before.cardHtml, "timeline rows identical after the mid-stream save");
  eq(after.toolsHtml, before.toolsHtml, "tool rows identical after the mid-stream save");
  assert(after.roundOpen === before.roundOpen, "commands open state identical after the save");
  assert(after.thoughtOpen === before.thoughtOpen, "thought open state identical after the save");
  api.saveConv();
  eq(render().cardHtml, before.cardHtml, "a second mid-stream save still changes nothing");
  eq(render().toolsHtml, before.toolsHtml, "a second mid-stream save still changes nothing");
});
