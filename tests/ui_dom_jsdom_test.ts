// deno-lint-ignore-file no-explicit-any
// [ui] DOM verification pass (Packet E): the editor context-menu DOM layer
// (ui/editor-ctx-nav.js + ui/editor-ctx-menu.js over the pure model in
// ui/editor-ctx-core.js / ui/editor-ctx-gen.js) and the tasks/questions
// transcript rendering (real feature slices + real paintTimeline, not
// stubs), exercised on a real jsdom document.
//
// jsdom has no layout engine: offsetWidth/offsetHeight/offsetParent are
// always 0/null, so geometry is asserted as far as jsdom allows — the
// 44px target comes from the real ui/editor.css computed style, and the
// menu clamp is asserted on the style the code writes. Real pixel
// geometry, Android's native long-press selection handles, and Enter/
// Space button activation (jsdom does not synthesize click from keydown)
// remain browser-only residuals; leaf activation is tested via click().
//
// Question cards are read-only by construction (no wait-for-human submit
// path exists yet — that seam belongs to the packet building it): these
// tests assert rendering only, including that no submittable control
// exists on a card.
import { loadJsdom, readUiSource } from "./jsdom_harness.ts";
import { readUiBundle } from "./ui_src.ts";

const jsdom = loadJsdom();

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

const esc = (v: unknown) =>
  String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// ---------------------------------------------------------------- editor
type EditorHarness = {
  dom: any; w: any; doc: any; ed: any; detach: () => void;
  toasts: string[]; formatted: () => number;
  menu: () => any; item: (label: string) => any;
  key: (el: any, k: string, opts?: Record<string, unknown>) => any;
  pointer: (el: any, type: string, pointerType: string, x?: number, y?: number) => any;
  contextMenu: (x?: number, y?: number) => any;
};

async function makeEditor(opts: {
  path?: string; value?: string; sel?: [number, number];
  diagnostics?: Array<Record<string, unknown>>; fakeTimers?: boolean;
} = {}): Promise<EditorHarness> {
  const { JSDOM } = jsdom;
  const css = await readUiSource("ui/editor.css");
  const dom = new JSDOM(
    `<!doctype html><head><style>${css}</style></head><body><textarea id="ed"></textarea></body>`,
    { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true },
  );
  const w = dom.window, doc = w.document;
  const toasts: string[] = [];
  let formatCount = 0;
  w.toast = (m: unknown) => toasts.push(String(m));
  w.esc = esc;
  w.kitFormatEditor = () => { formatCount++; };
  w.editorRulesRun = () => opts.diagnostics ?? [];
  if (opts.fakeTimers) {
    // Capture timers instead of waiting: the test fires them explicitly
    // and asserts the scheduled delays (550ms long-press, 700ms suppress).
    const timers = new Map<number, { cb: () => void; delay: number }>();
    let nextId = 1;
    w.setTimeout = (cb: () => void, delay: number) => { const id = nextId++; timers.set(id, { cb, delay }); return id; };
    w.clearTimeout = (id: number) => { timers.delete(id); };
    w.__timers = timers;
  }
  for (const f of ["editor-scan", "editor-ctx-core", "editor-ctx-gen", "editor-ctx-nav", "editor-ctx-menu"]) {
    w.eval(await readUiSource(`ui/${f}.js`));
  }
  const ed = doc.getElementById("ed");
  ed.value = opts.value ?? "export function greet(name) {\n  return 'hi ' + name;\n}\n";
  const [a, b] = opts.sel ?? [17, 17]; // caret on `greet`
  ed.focus();
  ed.setSelectionRange(a, b);
  const detach = w.editorCtxAttach(ed, opts.path ?? "src/a.ts");
  const menu = () => doc.querySelector(".wi-ctx-menu");
  const item = (label: string) =>
    [...doc.querySelectorAll(".wi-ctx-item")].find((el: any) => el.querySelector(".wi-ctx-label")?.textContent === label);
  const key = (el: any, k: string, o: Record<string, unknown> = {}) => {
    const ev = new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...o });
    el.dispatchEvent(ev);
    return ev;
  };
  const pointer = (el: any, type: string, pointerType: string, x = 10, y = 10) => {
    const ev = new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
    Object.defineProperty(ev, "pointerType", { value: pointerType });
    el.dispatchEvent(ev);
    return ev;
  };
  const contextMenu = (x = 10, y = 10) => {
    const ev = new w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y });
    ed.dispatchEvent(ev);
    return ev;
  };
  return { dom, w, doc, ed, detach, toasts, formatted: () => formatCount, menu, item, key, pointer, contextMenu };
}

testUi("ctx menu: right-click opens, focuses first item, 44px targets, clamped position", async () => {
  const h = await makeEditor();
  try {
    const ev = h.contextMenu(10000, 10000);
    assert(ev.defaultPrevented, "native context menu suppressed");
    const menu = h.menu();
    assert(menu, "menu rendered");
    eq(menu.getAttribute("role"), "menu");
    eq(menu.getAttribute("aria-label"), "Editor context menu");
    const items = [...h.doc.querySelectorAll(".wi-ctx-item")];
    assert(items.length >= 40, `full model rendered, got ${items.length} items`);
    assert(items.every((b: any) => b.getAttribute("role") === "menuitem"), "every item is a menuitem");
    eq(h.doc.activeElement, h.item("Go to"), "first enabled item focused on open");
    for (const parent of ["Go to", "Refactor", "Generate", "Ask AI"]) {
      eq(h.item(parent).getAttribute("aria-haspopup"), "menu", `${parent} haspopup`);
      eq(h.item(parent).getAttribute("aria-expanded"), "false", `${parent} starts collapsed`);
    }
    assert([...h.doc.querySelectorAll(".wi-ctx-sub")].every((s: any) => s.hidden), "all submenus start hidden");
    // 44px touch target from the real stylesheet (jsdom computed style).
    eq(h.w.getComputedStyle(h.item("Go to")).minHeight, "44px", ".wi-ctx-item min-height");
    // Clamp: jsdom offsets are 0, so the written position must still be
    // inside the viewport for an off-screen click point.
    const left = parseFloat(menu.style.left), top = parseFloat(menu.style.top);
    assert(left >= 4 && left <= h.w.innerWidth - 4, `left clamped: ${left}`);
    assert(top >= 4 && top <= h.w.innerHeight - 4, `top clamped: ${top}`);
  } finally { h.detach(); h.dom.window.close(); }
});

testUi("ctx menu: enablement follows context (symbol / selection / language)", async () => {
  // Symbol, no selection.
  let h = await makeEditor();
  try {
    h.contextMenu();
    eq(h.item("Definition").disabled, false, "definition with symbol");
    eq(h.item("Rename symbol (multi-file)…").disabled, false, "rename with symbol");
    eq(h.item("Extract function…").disabled, true, "extract needs a selection");
    eq(h.item("Format selection").disabled, true, "format-selection needs a selection");
    eq(h.item("Surround with").disabled, true, "surround needs a selection");
    eq(h.item("Format document").disabled, false, "format always available");
  } finally { h.detach(); h.dom.window.close(); }
  // Selection over the symbol.
  h = await makeEditor({ sel: [16, 21] });
  try {
    h.contextMenu();
    eq(h.item("Extract function…").disabled, false, "selection enables extract");
    eq(h.item("Format selection").disabled, false, "selection enables format-selection");
    eq(h.item("Surround with").disabled, false, "selection enables surround");
  } finally { h.detach(); h.dom.window.close(); }
  // Non-code file, no symbol.
  h = await makeEditor({ path: "data.json", value: '{ "greet": true }\n', sel: [3, 3] });
  try {
    h.contextMenu();
    eq(h.item("Definition").disabled, true, "no definition in json");
    eq(h.item("Rename symbol (multi-file)…").disabled, true, "no rename in json");
    eq(h.item("Generate").disabled, true, "no generate in json");
    eq(h.item("Quick fix / code actions").disabled, true, "no quick fix in json");
    eq(h.item("Format document").disabled, false, "format still available in json");
    eq(h.item("Copy reference (path:line)").disabled, false, "copy-ref always available");
  } finally { h.detach(); h.dom.window.close(); }
});

testUi("ctx menu: arrows skip hidden/disabled, wrap, Home/End, typeahead cycles", async () => {
  const h = await makeEditor();
  try {
    h.contextMenu();
    eq(h.doc.activeElement, h.item("Go to"));
    h.key(h.doc.activeElement, "ArrowDown");
    eq(h.doc.activeElement, h.item("Refactor"), "ArrowDown skips collapsed submenu items");
    h.key(h.doc.activeElement, "ArrowDown");
    eq(h.doc.activeElement, h.item("Generate"));
    h.key(h.doc.activeElement, "ArrowUp");
    eq(h.doc.activeElement, h.item("Refactor"), "ArrowUp moves back");
    h.key(h.doc.activeElement, "End");
    eq(h.doc.activeElement, h.item("Find in file / workspace"), "End goes to last visible item");
    h.key(h.doc.activeElement, "ArrowDown");
    eq(h.doc.activeElement, h.item("Go to"), "ArrowDown wraps to first");
    h.key(h.doc.activeElement, "ArrowUp");
    eq(h.doc.activeElement, h.item("Find in file / workspace"), "ArrowUp wraps to last");
    h.key(h.doc.activeElement, "Home");
    eq(h.doc.activeElement, h.item("Go to"), "Home goes to first");
    // Typeahead cycles through visible matches, skipping disabled ones
    // (Format selection is disabled without a selection).
    h.key(h.doc.activeElement, "f");
    eq(h.doc.activeElement, h.item("Format document"), "typeahead f -> Format document");
    h.key(h.doc.activeElement, "f");
    eq(h.doc.activeElement, h.item("Find in file / workspace"), "typeahead f again -> next f item");
    h.key(h.doc.activeElement, "f");
    eq(h.doc.activeElement, h.item("Format document"), "typeahead wraps");
  } finally { h.detach(); h.dom.window.close(); }
});

testUi("ctx menu: submenu open/close via ArrowRight/ArrowLeft/click/Escape; leaf ArrowRight is inert", async () => {
  const h = await makeEditor();
  try {
    h.contextMenu();
    h.key(h.doc.activeElement, "ArrowRight"); // Go to
    eq(h.item("Go to").getAttribute("aria-expanded"), "true", "ArrowRight expands submenu");
    eq(h.doc.activeElement, h.item("Definition"), "focus enters submenu");
    h.key(h.doc.activeElement, "ArrowDown");
    eq(h.doc.activeElement, h.item("Peek definition"), "arrows move inside open submenu");
    h.key(h.doc.activeElement, "ArrowLeft");
    eq(h.item("Go to").getAttribute("aria-expanded"), "false", "ArrowLeft collapses submenu");
    eq(h.doc.activeElement, h.item("Go to"), "focus returns to submenu parent");
    assert(h.menu(), "menu still open after ArrowLeft");
    // Click opens another submenu and closes the sibling.
    h.item("Refactor").click();
    eq(h.item("Refactor").getAttribute("aria-expanded"), "true");
    eq(h.doc.activeElement, h.item("Rename symbol (multi-file)…"), "click focuses first submenu item");
    h.item("Go to").click();
    eq(h.item("Refactor").getAttribute("aria-expanded"), "false", "sibling submenu closed + aria reset");
    eq(h.item("Go to").getAttribute("aria-expanded"), "true");
    // Escape inside a submenu closes only the submenu; again closes menu.
    h.key(h.doc.activeElement, "Escape");
    assert(h.menu(), "first Escape closes submenu, not the menu");
    eq(h.doc.activeElement, h.item("Go to"));
    h.key(h.doc.activeElement, "Escape");
    assert(!h.menu(), "second Escape closes the menu");
    eq(h.doc.activeElement, h.ed, "focus returns to the editor");
    // ArrowRight on a leaf must never activate it.
    h.contextMenu();
    h.item("Format document").focus();
    h.key(h.doc.activeElement, "ArrowRight");
    assert(h.menu(), "menu still open after ArrowRight on leaf");
    eq(h.formatted(), 0, "leaf not activated by ArrowRight");
    // Click activation runs the action and closes.
    h.item("Format document").click();
    eq(h.formatted(), 1, "click activates leaf");
    assert(!h.menu(), "menu closes on leaf activation");
  } finally { h.detach(); h.dom.window.close(); }
});

testUi("ctx menu: Shift+F10 and ContextMenu key open; plain F10 does not; outside pointerdown closes", async () => {
  const h = await makeEditor();
  try {
    h.key(h.ed, "F10");
    assert(!h.menu(), "plain F10 does not open");
    const ev = h.key(h.ed, "F10", { shiftKey: true });
    assert(ev.defaultPrevented && h.menu(), "Shift+F10 opens");
    h.pointer(h.menu(), "pointerdown", "mouse");
    assert(h.menu(), "pointerdown inside menu does not close it");
    h.pointer(h.doc.body, "pointerdown", "mouse");
    assert(!h.menu(), "outside pointerdown closes");
    h.key(h.ed, "ContextMenu");
    assert(h.menu(), "ContextMenu key opens");
    h.key(h.doc.activeElement, "Escape");
    assert(!h.menu(), "Escape closes");
  } finally { h.detach(); h.dom.window.close(); }
});

testUi("ctx menu: long-press timer, move-cancel, native-contextmenu suppression, detach cleanup", async () => {
  const h = await makeEditor({ fakeTimers: true });
  const timers: Map<number, { cb: () => void; delay: number }> = h.w.__timers;
  const byDelay = (d: number) => [...timers.entries()].find(([, t]) => t.delay === d);
  try {
    // Mouse never arms the long-press timer.
    h.pointer(h.ed, "pointerdown", "mouse");
    eq(timers.size, 0, "mouse pointerdown arms no timer");
    // Touch press, then move beyond the slop radius: timer cancelled.
    h.pointer(h.ed, "pointerdown", "touch", 10, 10);
    assert(byDelay(550), "touch pointerdown arms 550ms long-press");
    h.pointer(h.ed, "pointermove", "touch", 40, 10);
    assert(!byDelay(550), "move >12px cancels long-press");
    // Touch press held: timer opens the menu at the touch point.
    h.pointer(h.ed, "pointerdown", "touch", 30, 40);
    const press = byDelay(550);
    assert(press, "long-press re-armed");
    timers.delete(press![0]);
    press![1].cb();
    const menu = h.menu();
    assert(menu, "long-press opens menu");
    eq(menu.style.left, "30px", "menu at touch x");
    eq(menu.style.top, "40px", "menu at touch y");
    // Android's native contextmenu right after must not recreate the menu.
    h.contextMenu(30, 40);
    eq(h.menu(), menu, "native contextmenu after long-press is swallowed (same node)");
    // The suppression flag auto-clears: a later right-click still opens.
    const suppress = byDelay(700);
    assert(suppress, "suppression auto-clear scheduled");
    h.pointer(h.doc.body, "pointerdown", "mouse");
    assert(!h.menu(), "menu closed before re-open check");
    timers.delete(suppress![0]);
    suppress![1].cb();
    h.contextMenu();
    assert(h.menu(), "right-click after suppression window opens a fresh menu");
    h.key(h.doc.activeElement, "Escape");
    // Native contextmenu before the timer fires cancels the timer, so the
    // menu is not re-opened (resetting navigation) 550ms later.
    h.pointer(h.ed, "pointerdown", "touch", 10, 10);
    assert(byDelay(550), "timer armed again");
    h.contextMenu();
    assert(h.menu(), "native contextmenu opens");
    assert(!byDelay(550), "opening cancels the pending long-press timer");
    h.key(h.doc.activeElement, "Escape");
    // Detach with a pending press: timer cleared, listeners gone.
    h.pointer(h.ed, "pointerdown", "touch", 10, 10);
    assert(byDelay(550), "timer armed before detach");
    h.detach();
    eq(timers.size, 0, "detach clears pending timers");
    assert(!h.ed.dataset.ctxMenu, "detach clears the attach marker");
    h.contextMenu();
    assert(!h.menu(), "no menu after detach");
  } finally { h.dom.window.close(); }
});

testUi("ctx menu: quick-fix submenu and preview dialog (cancel refocuses editor)", async () => {
  const h = await makeEditor({
    value: "const x = 1;   \nconst y = 2;\n", sel: [2, 2],
    diagnostics: [{ line: 1, rule: "trailing-whitespace", message: "Trailing whitespace" }],
  });
  try {
    h.contextMenu();
    const qf = h.item("Quick fix (1 at cursor)");
    assert(qf, "quick-fix item shows diagnostic count");
    qf.click();
    const fix = h.item("Fix: Trailing whitespace");
    assert(fix, "quick-fix menu lists the fix");
    fix.click();
    await new Promise((r) => setTimeout(r, 0)); // async click handler
    const box = h.doc.querySelector(".wi-ctx-preview");
    assert(box, "preview dialog rendered");
    eq(box.getAttribute("role"), "dialog");
    assert(box.querySelector(".wi-ctx-diff.del"), "diff shows removed line");
    assert(box.querySelector(".wi-ctx-diff.add"), "diff shows added line");
    eq(h.doc.activeElement, box.querySelector('[data-p="apply"]'), "Apply focused in preview");
    eq(h.w.getComputedStyle(box.querySelector('[data-p="apply"]')).minHeight, "44px", "preview buttons are 44px targets");
    box.querySelector('[data-p="cancel"]').click();
    assert(!h.doc.querySelector(".wi-ctx-preview"), "cancel closes preview");
    eq(h.doc.activeElement, h.ed, "cancel refocuses editor");
  } finally { h.detach(); h.dom.window.close(); }
});

// ------------------------------------------------------- tasks/questions
async function loadTranscript(document: any, conv: any) {
  const slice = async (file: string, start: string, end?: string) => {
    const src = await Deno.readTextFile(new URL(`../ui/${file}`, import.meta.url));
    const a = src.indexOf(start);
    const b = end ? src.indexOf(end, a) : src.length;
    assert(a >= 0 && b > a, `${file} slice markers ${start}`);
    return src.slice(a, b);
  };
  const bundle = await readUiBundle("ui/chat-render.js");
  const t0 = bundle.indexOf("// ---- tool calls (nested under the response) ----");
  const t1 = bundle.indexOf("// ---- end tool descriptors ----", t0);
  assert(t0 > 0 && t1 > t0, "tool calls slice markers");
  const combined = [
    bundle.slice(t0, t1),
    await slice("chat-render-tasks.js", "// ---- chat tasks (per-turn task snapshot) ----", "// ---- end chat tasks ----"),
    await slice("chat-render-tasks-live.js", "// ---- incremental tasks rendering"),
    await Deno.readTextFile(new URL("../ui/chat-render-questions.js", import.meta.url)),
    await Deno.readTextFile(new URL("../ui/chat-render-questions-live.js", import.meta.url)),
    await slice("chat-render-timeline.js", "// ---- transcript timeline ----"),
    await slice("chat-render-timeline-entries.js", "// ---- transcript timeline entries ----", "// ---- end transcript timeline entries ----"),
    await slice("chat-render-timeline-live.js", "// ---- incremental timeline rendering", "// ---- end transcript timeline ----"),
  ].join("\n");
  const ms = (n: unknown) => !Number.isFinite(n as number) ? "—" : (n as number) >= 1000 ? ((n as number) / 1000).toFixed(2) + "s" : (n as number).toFixed(0) + "ms";
  const fn = new Function(
    "document", "conv", "esc", "ms", "preferences", "textOf", "copyText", "performance", "tlEditInfoForRow",
    `${combined}; return { paintTimeline, taskEntryHtml, questionEntryHtml };`,
  );
  return fn(
    document, conv, esc, ms,
    { communicationLog: true, toolOutputChars: 4000 },
    (c: unknown) => typeof c === "string" ? c : "",
    async () => {}, { now: () => 0 }, () => null,
  ) as any;
}

function transcriptFixture() {
  const board = JSON.stringify({
    op: "list", total: 2, counts: {}, next: null, ready_count: 0,
    tasks: [
      { id: "t1", title: "Write the parser", status: "active", priority: 0, updated: "2026-12-13T00:00:00.000Z" },
      { id: "t2", title: "Add <tests> & ship", status: "pending", priority: 0, updated: "2026-12-13T00:00:00.000Z" },
    ],
  });
  const m: any = {
    role: "assistant", content: "Working.",
    tool_calls: [
      { id: "call-f1", type: "function", function: { name: "fs_read", arguments: '{"path":"a.ts"}' } },
      { id: "call-t1", type: "function", function: { name: "task", arguments: '{"op":"list"}' } },
      { id: "call-q1", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Deploy <now>?", options: ["Yes", "No"] }) } },
    ],
    _m: {
      live: true,
      communications: [
        { seconds: 0, label: "Routing to a model" },
        { seconds: 1, label: "Running tool round 1: fs_read" },
        { seconds: 2, label: "Running tool round 2: task" },
        { seconds: 3, label: "Running tool round 3: ask_user" },
      ],
    },
  };
  const conv = {
    messages: [
      { role: "user", content: "go" }, m,
      { role: "tool", tool_call_id: "call-f1", content: "content" },
      { role: "tool", tool_call_id: "call-t1", content: board },
      { role: "tool", tool_call_id: "call-q1", content: '{"recorded":true,"question":"Deploy <now>?","options":["Yes","No"],"kind":"choice","answer":null}' },
    ],
  };
  return { m, conv };
}

testUi("transcript: per-round work blocks, then tasks, then question card; no badges/durations/status rows", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  const { m, conv } = transcriptFixture();
  const api = await loadTranscript(document, conv);
  const article = document.createElement("article");
  article.innerHTML = '<div class="md"></div>';
  document.body.append(article);
  api.paintTimeline(article, m, 1);
  const stack = article.querySelector(".tl-stack");
  assert(stack, "timeline card painted");
  const kinds = [...stack.children].map((el: any) =>
    el.querySelector(".tl-q-card") || el.classList.contains("tl-q-card") ? "question"
    : el.querySelector('[data-tl-key^="tasks:"]') ? "tasks"
    : el.textContent.includes("fs_read") || el.querySelector(".tl-row-btn") ? "work" : el.className);
  eq(JSON.stringify(kinds), JSON.stringify(["work", "work", "work", "tasks", "question"]), `entry order: ${kinds}`);
  eq(article.querySelectorAll(".tl-stack > .tl-entry").length, 4, "exactly 3 work + tasks entries (question is a card)");
  // No badges, no duration placeholders on tasks/question, no status rows.
  assert(!article.querySelector('[data-tl-key^="tasks:"] .tl-dur'), "tasks row has no duration");
  assert(!article.querySelector(".tl-q-card .tl-dur"), "question card has no duration");
  assert(!article.querySelector(".tl-badge"), "no count badge anywhere");
  assert(!stack.textContent.includes("Routing to a model"), "machine-status line is not a row");
  assert(!/round \d/i.test(stack.textContent), "no round numbers in the transcript");
  // Tasks rendering: counts summary, escaped titles, status marks.
  const tasksBtn = article.querySelector('[data-tl-key="tasks:1"].tl-row-btn');
  assert(tasksBtn, "tasks row keyed tasks:1");
  assert(tasksBtn.textContent.includes("1 active · 1 pending"), `counts summary: ${tasksBtn.textContent}`);
  const rows = [...article.querySelectorAll(".tl-task")];
  eq(rows.length, 2, "two task rows");
  eq(rows[0].dataset.taskStatus, "active");
  assert(rows[0].textContent.includes("running") && rows[0].textContent.includes("Write the parser"));
  assert(rows[1].textContent.includes("Add <tests> & ship"), "task title escaped, not injected");
  assert(!rows[1].querySelector("tests"), "no element injected from task title");
  // Question card: read-only rendering, options are inert spans.
  const card = article.querySelector(".tl-q-card");
  assert(card, "question card rendered");
  eq(card.dataset.qStatus, "open", "record-only ack leaves question open");
  assert(card.querySelector(".tl-q-text").textContent.includes("Deploy <now>?"), "question text escaped");
  eq([...card.querySelectorAll(".tl-q-opt")].map((el: any) => el.textContent).join(","), "Yes,No");
  assert([...card.querySelectorAll(".tl-q-opt")].every((el: any) => el.tagName === "SPAN"), "options are inert spans");
  assert(!card.querySelector("button, input, textarea, select, a"), "no submittable control on the card (read-only seam)");
  assert(card.querySelector(".tl-q-status").textContent.includes("Awaiting reply"), "open status line");
});

testUi("transcript: live repaint updates tasks + answered question in place (node identity)", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  const { m, conv } = transcriptFixture();
  const api = await loadTranscript(document, conv);
  const article = document.createElement("article");
  article.innerHTML = '<div class="md"></div>';
  document.body.append(article);
  api.paintTimeline(article, m, 1);
  const tasksEntry = article.querySelector('[data-tl-key="tasks:1"].tl-entry');
  const card = article.querySelector(".tl-q-card");
  assert(tasksEntry && card, "first paint rendered both");
  // Turn settles: board now all done, question answered via stored record.
  m._m.live = false;
  m._m.tasks = [
    { id: "t1", title: "Write the parser", status: "done", seq: 0 },
    { id: "t2", title: "Add <tests> & ship", status: "done", seq: 1 },
  ];
  m._m.timeline = { questions: [{ id: "call-q1", text: "Deploy <now>?", options: ["Yes", "No"], status: "answered", answer: "Yes", seq: 0, answerSeq: 4 }] };
  // Derivation from tool rows wins over stored tasks, so also settle the
  // board result the derivation reads.
  conv.messages[3].content = JSON.stringify({
    op: "list", total: 2, counts: {}, next: null, ready_count: 0,
    tasks: [
      { id: "t1", title: "Write the parser", status: "done", priority: 0, updated: "2026-12-13T00:01:00.000Z" },
      { id: "t2", title: "Add <tests> & ship", status: "done", priority: 0, updated: "2026-12-13T00:01:00.000Z" },
    ],
  });
  conv.messages[4].content = '{"answer":"Yes"}';
  api.paintTimeline(article, m, 1);
  eq(article.querySelector('[data-tl-key="tasks:1"].tl-entry'), tasksEntry, "tasks entry node identity preserved");
  eq(article.querySelector(".tl-q-card"), card, "question card node identity preserved");
  const rows = [...article.querySelectorAll(".tl-task")];
  assert(rows.every((r: any) => r.dataset.taskStatus === "done" && r.textContent.includes("done")), "task rows updated in place");
  assert(article.querySelector('[data-tl-key="tasks:1"].tl-row-btn').textContent.includes("2 done"), "counts updated");
  eq(card.dataset.qStatus, "answered");
  eq(card.querySelector(".tl-q-answer")?.textContent, "Yes", "answer line inside the card");
  assert(card.querySelector(".tl-q-status").textContent.includes("Answered"), "answered status line");
  assert(!card.querySelector("button, input, textarea"), "answered card still has no submittable control");
});

testUi("runs banner: pending question reattaches after reload as the tappable gate card", async () => {
  const { JSDOM } = jsdom;
  const dom = new JSDOM(`<!doctype html><body><div id="thread"></div></body>`, {
    url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const w = dom.window, doc = w.document;
  try {
    w.store = { get: (_k: string, d: unknown) => d, set: () => {} };
    w.toast = () => {};
    const asked: string[] = [];
    w.req = async (path: string) => {
      asked.push(path);
      if (path.startsWith("/v1/chat/runs?")) {
        // Running + not yet stale: not resumable, but waiting on a human.
        return { runs: [{ runId: "run-q1", resumable: false, toolRound: 2, messageCount: 5, streamedTextBytes: 100, updatedAt: Date.now() }] };
      }
      if (path === "/v1/chat/runs/run-q1/questions") {
        return { run_id: "run-q1", questions: [{ call_id: "call-1", question: "Deploy now?", options: ["Yes", "No"], kind: "choice", status: "pending", expires_at: Date.now() + 240_000, timeout_ms: 240_000 }] };
      }
      throw new Error(`unexpected req ${path}`);
    };
    const answers: any[] = [];
    w.chatRequest = async (path: string, opts: any) => {
      answers.push({ path, body: opts.body });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const gate = await Deno.readTextFile(new URL("../ui/chat-question-gate.js", import.meta.url));
    const banner = await Deno.readTextFile(new URL("../ui/runs-banner.js", import.meta.url));
    w.eval(`${gate}\n${banner}`);
    await new Promise((r) => setTimeout(r, 20));
    const card = doc.querySelector('[data-run="run-q1"]');
    assert(card, "banner card for the waiting run");
    eq(card.querySelector(".runs-banner-title")?.textContent, "Waiting for your answer");
    const q = card.querySelector(".q-card");
    assert(q, "same gate card reattached in the banner");
    eq(q.querySelector(".q-text")?.textContent, "Deploy now?");
    const resume = [...card.querySelectorAll(".runs-banner-actions button")].find((b: any) => b.textContent === "Resume");
    eq(resume.disabled, true, "resume disabled while question pending");
    const yes = [...q.querySelectorAll(".q-opt")].find((b: any) => b.textContent === "Yes");
    assert(yes && !yes.disabled, "option tappable");
    yes.click();
    await new Promise((r) => setTimeout(r, 20));
    eq(answers.length, 1, "one answer posted");
    eq(answers[0].path, "/v1/chat/runs/run-q1/question-answer");
    eq(answers[0].body.call_id, "call-1");
    eq(answers[0].body.answer, "Yes");
    eq(q.getAttribute("data-q-state"), "answered", "card settles answered");
    eq(resume.disabled, false, "resume enabled after answering");
    assert(asked.includes("/v1/chat/runs/run-q1/questions"), "reattach listing fetched");
  } finally { dom.window.close(); }
});

testUi("ctx menu: long-press suppresses native selection/callout only during the hold", async () => {
  const h = await makeEditor({ fakeTimers: true, sel: [16, 21] }); // "greet" selected
  const timers: Map<number, { cb: () => void; delay: number }> = h.w.__timers;
  const byDelay = (d: number) => [...timers.entries()].find(([, t]) => t.delay === d);
  const fire = (d: number) => { const t = byDelay(d); assert(t, `${d}ms timer armed`); timers.delete(t![0]); t![1].cb(); };
  const selectStart = () => {
    const ev = new h.w.Event("selectstart", { bubbles: true, cancelable: true });
    h.ed.dispatchEvent(ev);
    return ev;
  };
  try {
    // Quick tap: suppression never arms, selection untouched.
    h.pointer(h.ed, "pointerdown", "touch", 10, 10);
    h.pointer(h.ed, "pointerup", "touch", 10, 10);
    assert(!byDelay(250) && !h.ed.classList.contains("wi-ctx-pressing"), "quick tap never suppresses");
    eq(selectStart().defaultPrevented, false, "selectstart free outside a hold");
    // Still hold: 250ms arms suppression before the 550ms menu.
    h.pointer(h.ed, "pointerdown", "touch", 10, 10);
    fire(250);
    assert(h.ed.classList.contains("wi-ctx-pressing"), "pressing class on during hold");
    eq(h.w.getComputedStyle(h.ed).userSelect, "none", "user-select none during hold (editor.css)");
    const css = await Deno.readTextFile(new URL("../ui/editor.css", import.meta.url));
    assert(css.includes("-webkit-touch-callout:none"), "callout suppressed in CSS");
    eq(selectStart().defaultPrevented, true, "selectstart swallowed during hold");
    // Native gesture overwrites the selection with a word; menu restores it.
    h.ed.setSelectionRange(0, 6);
    fire(550);
    assert(h.menu(), "long-press menu opens");
    eq(h.ed.selectionStart, 16, "prior selection restored (start)");
    eq(h.ed.selectionEnd, 21, "prior selection restored (end)");
    // Lifting the finger ends suppression; normal selection resumes.
    h.pointer(h.ed, "pointerup", "touch", 10, 10);
    assert(!h.ed.classList.contains("wi-ctx-pressing"), "pressing class off after pointerup");
    eq(selectStart().defaultPrevented, false, "selectstart free again after hold");
    // Move beyond slop (scroll/drag-select) also ends suppression.
    h.pointer(h.ed, "pointerdown", "touch", 10, 10);
    fire(250);
    assert(h.ed.classList.contains("wi-ctx-pressing"), "pressing again");
    h.pointer(h.ed, "pointermove", "touch", 40, 10);
    assert(!h.ed.classList.contains("wi-ctx-pressing"), "move ends suppression");
    assert(!byDelay(550), "move cancels menu timer");
  } finally { h.detach(); h.dom.window.close(); }
});
