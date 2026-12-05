// Exercise the actual browser watch/refresh code with controlled timers and IO.
import { readUiBundle } from "./ui_src.ts";
const source = await readUiBundle("ui/workspace.js");
const start = source.indexOf("let wsWatchTimer = null;");
const end = source.indexOf("// ---- workspace split pane", start);
if (start < 0 || end < 0) throw new Error("workspace watch code not found");
const makeWatch = new Function(`
  let tick, lists = 0, session = 'one', resolveList;
  let chatCtl = null, current = 'chat', wsFiles = [];
  const wsp = { open: false }, wsDrawer = { classList: { contains: () => drawer } };
  let drawer = false;
  const document = { hidden: false }, box = { innerHTML: '' };
  const $ = () => box, esc = String, sessionId = () => session;
  const diffWsFiles = () => {}, renderWsFiles = () => {}, wspOnFiles = () => {};
  const setInterval = (fn) => { tick = fn; return 1; }, clearInterval = () => { tick = null; };
  let delayed = false;
  const wsExec = async () => { lists++; if (delayed) await new Promise(r => resolveList = r); return { files: [], sig: 'sig' }; };
  ${source.slice(start, end)}
  return { wsWatch, wsRefresh, fire: () => tick?.(), count: () => lists,
    setStreaming: x => chatCtl = x, setOpen: x => wsp.open = x,
    setDrawer: x => drawer = x, setHidden: x => document.hidden = x,
    setSession: x => session = x, setDelay: x => delayed = x,
    release: () => { delayed = false; resolveList(); } };
`) as () => any;
const assert = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };

Deno.test("workspace watch polls only a visible workspace during streaming", async () => {
  const w = makeWatch();
  w.setOpen(true); w.wsWatch(true); w.fire();
  assert(w.count() === 0, "idle workspace must not poll");
  w.setStreaming({}); w.setHidden(true); w.fire();
  assert(w.count() === 0, "hidden tab must not poll");
  w.setHidden(false); w.setOpen(false); w.fire();
  assert(w.count() === 0, "unrelated sheets must not poll");
  w.setDrawer(true); w.fire();
  await Promise.resolve(); await Promise.resolve();
  assert(w.count() === 1, "visible drawer polls during streaming");
});

Deno.test("workspace refresh coalesces overlapping work and runs a trailing refresh", async () => {
  const w = makeWatch(); w.setDelay(true);
  const first = w.wsRefresh(true);
  const second = w.wsRefresh(true);
  assert(w.count() === 1, "overlapping calls share a request");
  w.release(); await Promise.all([first, second]);
  assert(w.count() === 2, "one trailing refresh catches writes during the first request");
});
