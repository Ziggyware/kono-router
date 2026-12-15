// Acceptance tests for the live chat tasks slice (Packet C).
// tlUpdateTasks against a minimal in-test DOM, mirroring the streaming
// harness in tests/chat_transcript_timeline_test.ts: real update code,
// real MiniDOM nodes, identity checks (===) proving rows are updated in
// place, never rebuilt. No browser, no server.
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

type TaskEntry = { id: string; title: string; status: string; seq: number; evidence?: string };
type Api = {
  taskEntryHtml: (tasks: TaskEntry[], m: unknown, ctx?: Record<string, unknown>) => string;
  tlIndexTasksNode: (root: MiniEl) => TasksNode;
  tlCreateTasksNode: (tasks: TaskEntry[], m: unknown, ctx?: Record<string, unknown>) => TasksNode | null;
  tlUpdateTasks: (node: TasksNode, entry: { type: string; tasks: TaskEntry[]; interrupted?: boolean }, m: unknown) => void;
};
type TasksNode = {
  root: MiniEl;
  btn: MiniEl | null;
  body: MiniEl | null;
  countsEl: MiniEl | null;
  listEl: MiniEl | null;
  rows: Map<string, { root: MiniEl; statusEl: MiniEl | null }>;
};

async function loadApi(): Promise<Api> {
  const tasksSrc = await Deno.readTextFile(new URL("../ui/chat-render-tasks.js", import.meta.url));
  const start = tasksSrc.indexOf("// ---- chat tasks (per-turn task snapshot) ----");
  const end = tasksSrc.indexOf("// ---- end chat tasks ----", start);
  assert(start > 0 && end > start, "chat tasks slice markers missing");
  const liveSrc = await Deno.readTextFile(new URL("../ui/chat-render-tasks-live.js", import.meta.url));
  const liveStart = liveSrc.indexOf("// ---- incremental tasks rendering (keyed rows, in-place updates) ----");
  const liveEnd = liveSrc.indexOf("// ---- end incremental tasks rendering ----", liveStart);
  assert(liveStart > 0 && liveEnd > liveStart, "incremental tasks slice markers missing");
  const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const tlIsOpen = (_m: unknown, _key: string, fallback: boolean) => fallback;
  const document = { createElement: (tag: string) => new MiniEl(tag) };
  const combined = [tasksSrc.slice(start, end), liveSrc.slice(liveStart, liveEnd)].join("\n");
  const fn = new Function("document", "esc", "tlIsOpen",
    `${combined}; return { taskEntryHtml, tlIndexTasksNode, tlCreateTasksNode, tlUpdateTasks };`);
  return fn(document, esc, tlIsOpen) as Api;
}

// ---- Compact MiniDOM (trimmed from tests/chat_transcript_timeline_test.ts) ----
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
// ---- end MiniDOM ----

/** A tasks entry mounted in a fake thread article, like paint() owns it. */
function mountTasks(api: Api, tasks: TaskEntry[]) {
  const thread = new MiniEl("div");
  thread.scrollTop = 50;
  thread.scrollHeight = 1000;
  thread.clientHeight = 200;
  const article = new MiniEl("article");
  thread.appendChild(article);
  const host = new MiniEl("div");
  host.innerHTML = api.taskEntryHtml(tasks, {}, {});
  article.appendChild(host.firstElementChild!);
  const root = article.querySelector(".tl-entry")!;
  const node = api.tlIndexTasksNode(root);
  return { thread, article, root, node };
}
const rowFor = (node: TasksNode, id: string) => node.rows.get(id)?.root ?? null;
const statusFor = (node: TasksNode, id: string) => rowFor(node, id)?.querySelector(".tl-task-status")?.textContent ?? null;

Deno.test("live tasks: status change updates textContent only, node identity preserved", async () => {
  const api = await loadApi();
  const { thread, article, node } = mountTasks(api, [
    { id: "a1", title: "Write the parser", status: "active", seq: 0 },
  ]);
  const row = rowFor(node, "a1")!;
  const statusEl = row.querySelector(".tl-task-status")!;
  const body = article.querySelector(".tl-body")!;
  assert(!body.hidden, "entry starts open: tasks visible");
  eq(statusEl.textContent, "● running", "active mark at mount");
  assert(row.classList.contains("tl-running"), "active row carries the live treatment");
  api.tlUpdateTasks(node, { type: "tasks", tasks: [{ id: "a1", title: "Write the parser", status: "done", seq: 1, evidence: "deno test: 4 passed" }] }, {});
  assert(rowFor(node, "a1") === row, "row node is the same object after the update");
  assert(row.querySelector(".tl-task-status") === statusEl, "status span is the same object");
  eq(statusEl.textContent, "✓ done", "status text updated in place");
  assert(row.classList.contains("tl-task-done"), "done class applied");
  assert(!row.classList.contains("tl-running"), "live treatment clears on finish");
  eq(row.querySelector(".tl-lbl")!.textContent, "Write the parser", "title untouched");
  eq(row.querySelector(".tl-dur"), null, "no duration placeholder appears");
  assert(!body.hidden, "open state unchanged by the update");
  eq(thread.scrollTop, 50, "scroll untouched by the update");
  // A repaint with the same frame changes nothing at all.
  api.tlUpdateTasks(node, { type: "tasks", tasks: [{ id: "a1", title: "Write the parser", status: "done", seq: 1, evidence: "deno test: 4 passed" }] }, {});
  assert(rowFor(node, "a1") === row, "same frame never rebuilds the row");
});

Deno.test("live tasks: out-of-order frames converge, never regress done→active", async () => {
  const api = await loadApi();
  const { node } = mountTasks(api, [
    { id: "a1", title: "Ship it", status: "active", seq: 4 },
    { id: "b2", title: "Fix the leak", status: "blocked", seq: 4 },
  ]);
  // The done frame lands first (seq 5).
  api.tlUpdateTasks(node, { type: "tasks", tasks: [
    { id: "a1", title: "Ship it", status: "done", seq: 5 },
    { id: "b2", title: "Fix the leak", status: "blocked", seq: 4 },
  ] }, {});
  eq(statusFor(node, "a1"), "✓ done", "done applied");
  // A stale frame (seq 3) claiming the task is active again: ignored.
  api.tlUpdateTasks(node, { type: "tasks", tasks: [
    { id: "a1", title: "Ship it", status: "active", seq: 3 },
    { id: "b2", title: "Fix the leak", status: "blocked", seq: 4 },
  ] }, {});
  eq(statusFor(node, "a1"), "✓ done", "stale frame never regresses done→active");
  // Even a newer frame (seq 6) may not reopen a done task.
  api.tlUpdateTasks(node, { type: "tasks", tasks: [
    { id: "a1", title: "Ship it", status: "active", seq: 6 },
    { id: "b2", title: "Fix the leak", status: "blocked", seq: 4 },
  ] }, {});
  eq(statusFor(node, "a1"), "✓ done", "newer frame still never regresses done→active");
  // A blocked task CAN be unblocked by a newer frame — only done is terminal-sticky.
  api.tlUpdateTasks(node, { type: "tasks", tasks: [
    { id: "a1", title: "Ship it", status: "done", seq: 6 },
    { id: "b2", title: "Fix the leak", status: "active", seq: 7 },
  ] }, {});
  eq(statusFor(node, "b2"), "● running", "blocked→active applies on a newer seq");
});

Deno.test("live tasks: interrupted turn never shows done or still-running", async () => {
  const api = await loadApi();
  const { node } = mountTasks(api, [
    { id: "a1", title: "Write the parser", status: "active", seq: 0 },
    { id: "b2", title: "Run the suite", status: "done", seq: 0 },
    { id: "c3", title: "Draft the docs", status: "pending", seq: 0 },
  ]);
  api.tlUpdateTasks(node, { type: "tasks", tasks: [
    { id: "a1", title: "Write the parser", status: "active", seq: 1 },
    { id: "b2", title: "Run the suite", status: "done", seq: 1 },
    { id: "c3", title: "Draft the docs", status: "pending", seq: 1 },
  ], interrupted: true }, {});
  eq(statusFor(node, "a1"), "○ interrupted", "active task renders interrupted, never done");
  assert(!rowFor(node, "a1")!.classList.contains("tl-running"), "interrupted row is not still-running");
  assert(rowFor(node, "a1")!.classList.contains("tl-task-interrupted"), "interrupted class applied");
  eq(statusFor(node, "b2"), "✓ done", "finished task is untouched by the interruption");
  eq(statusFor(node, "c3"), "○ interrupted", "pending task is interrupted too");
});

Deno.test("live tasks: rows append, remove, and reorder in place", async () => {
  const api = await loadApi();
  const { node } = mountTasks(api, [
    { id: "a1", title: "First", status: "pending", seq: 0 },
    { id: "b2", title: "Second", status: "pending", seq: 0 },
  ]);
  const firstRow = rowFor(node, "a1")!;
  const secondRow = rowFor(node, "b2")!;
  // A third task arrives and the first finishes: the entry arrives in
  // status order, and the live rows follow the entry's order.
  api.tlUpdateTasks(node, { type: "tasks", tasks: [
    { id: "c3", title: "Third", status: "active", seq: 1 },
    { id: "b2", title: "Second", status: "pending", seq: 1 },
    { id: "a1", title: "First", status: "done", seq: 1 },
  ] }, {});
  assert(rowFor(node, "a1") === firstRow, "finished row is the same node");
  assert(rowFor(node, "b2") === secondRow, "surviving row is the same node");
  const thirdRow = rowFor(node, "c3");
  assert(thirdRow, "new row appended");
  eq(thirdRow!.querySelector(".tl-lbl")!.textContent, "Third", "new row title");
  eq(node.listEl!.children.map((c) => c.getAttribute("data-task-id")).join(","), "c3,b2,a1", "rows reordered to the new snapshot order");
  eq(node.countsEl!.textContent, "1 active · 1 pending · 1 done", "counts summarise the new snapshot");
  // The first task drops out of the snapshot: its node is removed, the rest stay.
  api.tlUpdateTasks(node, { type: "tasks", tasks: [
    { id: "c3", title: "Third", status: "active", seq: 2 },
    { id: "b2", title: "Second", status: "pending", seq: 2 },
  ] }, {});
  eq(rowFor(node, "a1"), null, "dropped row is gone");
  assert(rowFor(node, "b2") === secondRow, "remaining rows keep identity after a removal");
  assert(rowFor(node, "c3") === thirdRow, "appended row keeps identity after a removal");
  eq(node.countsEl!.textContent, "1 active · 1 pending", "counts follow the removal");
});

Deno.test("live tasks: evidence appears and clears without rebuilding the row", async () => {
  const api = await loadApi();
  const { node } = mountTasks(api, [
    { id: "a1", title: "Ship it", status: "active", seq: 0 },
  ]);
  const row = rowFor(node, "a1")!;
  eq(row.querySelector(".tl-task-evidence"), null, "no evidence span at mount");
  api.tlUpdateTasks(node, { type: "tasks", tasks: [{ id: "a1", title: "Ship it", status: "blocked", seq: 1, evidence: "dependency incomplete: parser" }] }, {});
  assert(rowFor(node, "a1") === row, "row identity preserved when evidence appears");
  const ev = row.querySelector(".tl-task-evidence")!;
  eq(ev.textContent, "dependency incomplete: parser", "evidence text in place");
  eq(statusFor(node, "a1"), "✗ blocked", "blocked mark with the reason");
  api.tlUpdateTasks(node, { type: "tasks", tasks: [{ id: "a1", title: "Ship it", status: "active", seq: 2 }] }, {});
  eq(row.querySelector(".tl-task-evidence"), null, "evidence span clears when the evidence is gone");
  assert(rowFor(node, "a1") === row, "row identity preserved when evidence clears");
});
