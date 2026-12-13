// Live tests for Packet D (questions feature) — POST-HOC build.
//
// MiniDOM harness (same approach as tests/chat_transcript_timeline_test.ts:
// real render/update code against a minimal in-test DOM, identity checks
// with === proving rows are updated in place, never rebuilt). No browser,
// no network, no submit path exists to exercise — the point is that the
// card cannot submit: there are no buttons/inputs, and a stale card never
// re-arms.
const decodeEntities = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) {
    throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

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
  private _text: string | null = null;
  constructor(tag: string) {
    this.tagName = tag === "#text" ? "#text" : tag.toUpperCase();
    this.classList = new MiniClassList(this);
  }
  get parentElement(): MiniEl | null {
    return this.parentNode && this.parentNode.tagName !== "#text" ? this.parentNode : null;
  }
  get firstElementChild(): MiniEl | null {
    return this.children.find((c) => c.tagName !== "#text") ?? null;
  }
  get nextSibling(): MiniEl | null {
    if (!this.parentNode) return null;
    return this.parentNode.children[this.parentNode.children.indexOf(this) + 1] ?? null;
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
    const attrs = [...this.attrs.entries()]
      .map(([k, v]) => ` ${k}="${String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`).join("");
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
  }
  getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  removeAttribute(k: string) {
    this.attrs.delete(k);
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
    while (el) {
      if (el.tagName !== "#text" && matchesSelector(el, sel)) return el;
      el = el.parentNode;
    }
    return null;
  }
  matches(sel: string) { return matchesSelector(this, sel); }
}

function parseCompound(compound: string) {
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

const esc = (value: unknown) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

type LiveApi = {
  deriveQuestions: (m: unknown, i: number, messages?: unknown[]) => Array<Record<string, any>>;
  questionEntryHtml: (q: unknown, m: unknown, ctx?: Record<string, unknown>) => string;
  tlUpdateQuestion: (node: unknown, entry: Record<string, unknown>, m?: unknown) => boolean;
  tlBufferQuestionAnswer: (id: string, entry: Record<string, unknown>) => void;
  tlQuestionBufferSize: () => number;
};

async function loadLiveApi(): Promise<LiveApi> {
  const render = await Deno.readTextFile(new URL("../ui/chat-render-questions.js", import.meta.url));
  const live = await Deno.readTextFile(new URL("../ui/chat-render-questions-live.js", import.meta.url));
  const documentStub = { createElement: (tag: string) => new MiniEl(tag) };
  const fn = new Function(
    "document",
    "conv",
    "esc",
    `${render}\n${live}\n; return { deriveQuestions, questionEntryHtml, tlUpdateQuestion, tlBufferQuestionAnswer, tlQuestionBufferSize };`,
  );
  return fn(documentStub, { messages: [] }, esc) as LiveApi;
}

function cardNode(api: LiveApi, entry: Record<string, unknown>): MiniEl {
  const wrap = new MiniEl("div");
  wrap.innerHTML = api.questionEntryHtml(entry, {}, {});
  const card = wrap.firstElementChild;
  assert(card, "card node created from questionEntryHtml");
  return card!;
}

const openEntry = (id: string, text = "Pick one?"): Record<string, unknown> => ({
  id,
  text,
  options: ["alpha", "beta"],
  status: "open",
  seq: 0,
});

Deno.test("live: answer attaches in place — node identity preserved, chips untouched", async () => {
  const api = await loadLiveApi();
  const card = cardNode(api, openEntry("call_1"));
  const chipsBefore = card.querySelectorAll(".tl-q-opt");
  eq(chipsBefore.length, 2, "two option chips");
  const textBefore = card.querySelector(".tl-q-text");
  assert(!card.querySelector(".tl-q-answer"), "no answer row while open");
  const ok = api.tlUpdateQuestion(
    card,
    { ...openEntry("call_1"), status: "answered", answer: "beta", answerSeq: 1 },
    {},
  );
  eq(ok, true);
  assert(card.querySelector(".tl-q-answer")?.textContent === "beta", "answer row attached inside the card");
  eq(card.getAttribute("data-q-status"), "answered");
  assert(card.querySelector(".tl-q-status")?.textContent === "Answered", "status line updated");
  // Identity: the same nodes the reader is looking at.
  eq(card.querySelector(".tl-q-text"), textBefore, "question text node preserved");
  const chipsAfter = card.querySelectorAll(".tl-q-opt");
  eq(chipsAfter[0], chipsBefore[0], "chip 0 is the same node");
  eq(chipsAfter[1], chipsBefore[1], "chip 1 is the same node");
  // A second update with the same answer is a no-op, not a rebuild.
  api.tlUpdateQuestion(card, { ...openEntry("call_1"), status: "answered", answer: "beta", answerSeq: 1 }, {});
  eq(card.querySelectorAll(".tl-q-opt")[0], chipsBefore[0], "still the same chip after a repeat update");
});

Deno.test("live: buffered answer attaches once the question arrives; never to the wrong question", async () => {
  const api = await loadLiveApi();
  api.tlBufferQuestionAnswer("call_2", { id: "call_2", status: "answered", answer: "beta", answerSeq: 3 });
  const card2 = cardNode(api, openEntry("call_2"));
  api.tlUpdateQuestion(card2, openEntry("call_2"), {});
  assert(card2.querySelector(".tl-q-answer")?.textContent === "beta", "buffered answer attached to its own question");
  eq(api.tlQuestionBufferSize(), 0, "buffer drained");
  // Wrong-question guard: an answer buffered for call_9 must not land on call_1.
  api.tlBufferQuestionAnswer("call_9", { id: "call_9", status: "answered", answer: "wrong", answerSeq: 5 });
  const card1 = cardNode(api, openEntry("call_1"));
  api.tlUpdateQuestion(card1, openEntry("call_1"), {});
  assert(!card1.querySelector(".tl-q-answer"), "no answer row on the wrong question");
  eq(card1.getAttribute("data-q-status"), "open", "wrong question stays open");
  eq(api.tlQuestionBufferSize(), 1, "buffer still holds the call_9 answer");
});

Deno.test("live: stale card has no submit path and never re-arms to open", async () => {
  const api = await loadLiveApi();
  const stale = cardNode(api, { ...openEntry("call_1"), status: "stale" });
  assert(stale.classList.contains("tl-q-stale"), "stale class on the card");
  for (const sel of ["button", "input", "textarea", "form", "[data-act]"]) {
    eq(stale.querySelectorAll(sel).length, 0, `no ${sel} in a stale card — a stale tap cannot submit`);
  }
  // An open entry must not revive a stale card.
  api.tlUpdateQuestion(stale, openEntry("call_1"), {});
  assert(stale.classList.contains("tl-q-stale"), "still stale after an open update");
  eq(stale.getAttribute("data-q-status"), "stale");
  assert(!stale.querySelector(".tl-q-answer"), "no answer row invented by the open update");
  // ...but a recorded answer still applies (exact join wins over stale).
  api.tlUpdateQuestion(stale, { ...openEntry("call_1"), status: "answered", answer: "late yes", answerSeq: 2 }, {});
  assert(!stale.classList.contains("tl-q-stale"), "recorded answer un-stales the card");
  assert(stale.querySelector(".tl-q-answer")?.textContent === "late yes", "late answer shown");
  // tlUpdateQuestion on a node with no card reports false and changes nothing.
  const bare = new MiniEl("div");
  eq(api.tlUpdateQuestion(bare, openEntry("call_1"), {}), false);
});

Deno.test("live: two open questions are independent", async () => {
  const api = await loadLiveApi();
  const card1 = cardNode(api, openEntry("call_1", "First?"));
  const card2 = cardNode(api, openEntry("call_2", "Second?"));
  api.tlUpdateQuestion(card1, { ...openEntry("call_1", "First?"), status: "answered", answer: "alpha", answerSeq: 1 }, {});
  assert(card1.querySelector(".tl-q-answer")?.textContent === "alpha", "first question answered");
  eq(card1.getAttribute("data-q-status"), "answered");
  assert(!card2.querySelector(".tl-q-answer"), "second question untouched");
  eq(card2.getAttribute("data-q-status"), "open", "second question still open");
  assert(card2.querySelector(".tl-q-text")?.textContent === "Second?", "second question text intact");
});

Deno.test("live: options rebuild only when the set changes", async () => {
  const api = await loadLiveApi();
  const card = cardNode(api, openEntry("call_1"));
  const chips = card.querySelectorAll(".tl-q-opt");
  // Answer-only update keeps chips; an options change rebuilds them.
  api.tlUpdateQuestion(card, { ...openEntry("call_1"), status: "answered", answer: "alpha" }, {});
  eq(card.querySelectorAll(".tl-q-opt")[0], chips[0], "chips kept on answer-only update");
  api.tlUpdateQuestion(card, { id: "call_1", text: "Pick one?", options: ["gamma"], status: "answered", answer: "alpha" }, {});
  const rebuilt = card.querySelectorAll(".tl-q-opt");
  eq(rebuilt.length, 1, "one chip after options change");
  eq(rebuilt[0].textContent, "gamma");
  assert(rebuilt[0] !== chips[0], "changed set rebuilds the chips");
});
