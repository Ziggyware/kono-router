// Exercise the actual browser watch/refresh code with controlled timers and IO.
import { readUiBundle } from "./ui_src.ts";
const source = await readUiBundle("ui/workspace.js");
const start = source.indexOf("let wsWatchTimer = null;");
const end = source.indexOf("// ---- workspace split pane", start);
if (start < 0 || end < 0) throw new Error("workspace watch code not found");
const makeWatch = new Function(`
  let tick, lists = 0, heads = 0, fullSig = null, session = 'one', resolveList;
  let chatCtl = null, current = 'chat', wsFiles = [];
  const wsp = { open: false }, wsDrawer = { classList: { contains: () => drawer } };
  let drawer = false;
  const document = { hidden: false, addEventListener: () => {} }, window = { addEventListener: () => {} }, box = { innerHTML: '' };
  const $ = () => box, esc = String, sessionId = () => session;
  const diffWsFiles = () => {}, renderWsFiles = () => {}, wspOnFiles = () => {};
  const setInterval = (fn) => { tick = fn; return 1; }, clearInterval = () => { tick = null; };
  let delayed = false;
  let wsListEpoch = 0, wsListLast = null; const wsListFresh = () => false; // listing-cache state declared earlier in workspace.js
  const wsExec = async (_n, a) => { lists++; if (a?.limit === 1) heads++; fullSig = fullSig ?? 'sig'; if (delayed) await new Promise(r => resolveList = r); return { files: [], sig: sigNow }; };
  let sigNow = 'sig';
  ${source.slice(start, end)}
  return { wsWatch, wsRefresh, wsp, fire: () => tick?.(), count: () => lists, heads: () => heads, setSig: x => sigNow = x, stats: () => wsRefreshStats,
    setStreaming: x => chatCtl = x, setOpen: x => wsp.open = x,
    setDrawer: x => drawer = x, setHidden: x => document.hidden = x,
    setSession: x => session = x, setDelay: x => delayed = x,
    release: () => { delayed = false; resolveList(); } };
`) as () => any;
const assert = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };

Deno.test("workspace watch polls only a visible, open workspace", async () => {
  const w = makeWatch();
  w.wsWatch(true); w.fire();
  assert(w.count() === 0, "a closed workspace must not poll");
  w.setOpen(true); w.setHidden(true); w.fire();
  assert(w.count() === 0, "hidden tab must not poll");
  w.setHidden(false); w.setOpen(false); w.fire();
  assert(w.count() === 0, "unrelated sheets must not poll");
  w.setDrawer(true); w.fire();
  await Promise.resolve(); await Promise.resolve();
  assert(w.count() === 1, "visible drawer polls");
  w.setDrawer(false); w.setOpen(true); w.setStreaming(null);
  for (let j = 0; j < 6; j++) await Promise.resolve();
  w.fire();
  for (let j = 0; j < 6; j++) await Promise.resolve();
  assert(w.count() === 2, "an open idle workspace still notices other-tab writes");
});

Deno.test("workspace refresh coalesces overlapping work and runs a trailing refresh", async () => {
  const w = makeWatch(); w.setDelay(true);
  const first = w.wsRefresh(true);
  const second = w.wsRefresh(true);
  assert(w.count() === 1, "overlapping calls share a request");
  w.release(); await Promise.all([first, second]);
  assert(w.count() === 2, "one trailing refresh catches writes during the first request");
});

Deno.test("ifChanged refresh asks for one row and only lists the workspace when the sig moved", async () => {
  const w = makeWatch();
  await w.wsRefresh(true);
  assert(w.count() === 1 && w.heads() === 0, "the first refresh is a full listing");
  await w.wsRefresh(true, { ifChanged: true });
  await w.wsRefresh(true, { ifChanged: true });
  assert(w.count() === 3 && w.heads() === 2, "unchanged sig: two one-row checks, no full listing");
  assert(w.stats().unchanged === 2 && w.stats().full === 1, "stats count skipped and full listings");
  w.setSig("sig2");
  await w.wsRefresh(true, { ifChanged: true });
  assert(w.count() === 5 && w.stats().full === 2, "a moved sig triggers the full listing");
  await w.wsRefresh(true);
  assert(w.stats().full === 3, "an explicit refresh always lists");
});

Deno.test("an idle watch polls with one-row checks and backs off while the workspace is quiet", async () => {
  const w = makeWatch();
  w.setOpen(true); w.setDrawer(true);
  await w.wsRefresh(true);
  w.wsWatch(true);
  for (let i = 0; i < 12; i++) { w.fire(); for (let j = 0; j < 6; j++) await Promise.resolve(); }
  assert(w.stats().full === 1, "a quiet workspace is never fully re-listed");
  assert(w.heads() > 0 && w.heads() < 12, `quiet polling backs off (made ${w.heads()} of 12 ticks)`);
});
