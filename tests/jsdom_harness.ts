// Shared jsdom loader + harness-with-reset for the [ui] DOM tests.
//
// jsdom is a declared devDependency (package.json, pinned by deno.lock);
// `deno install` materializes it into node_modules, and that pinned copy
// is preferred so every [ui] test runs the same DOM implementation. The
// legacy /tmp/tools location is kept as a fallback for checkouts where
// dependencies were never installed. When neither resolves, loadJsdom()
// returns null and callers mark their [ui] tests ignored — they must not
// silently pass, so the ignore shows up in the test counts.
//
// Why a shared harness: building a fresh JSDOM from index.html plus
// evaluating the UI slices cost ~0.8-3s PER TEST (measured: 8 [ui] tests
// in chat_settings_revamp_test.ts took 27s of the file's 35s), because
// the slices' top-level code builds the settings panel, mode picker and
// model browser against the full dashboard markup. The slices use
// top-level const/let in one shared lexical scope, so they cannot be
// re-evaluated in the same window — but they don't need to be: one
// window per test file, with state reset between tests, is equivalent
// for tests that only drive the UI through its public surface.
//
// Reset contract (createSharedUiHarness): after the first build (+ two
// ticks so async init like the component-map fetch settles) the harness
// snapshots localStorage, every form control's value/checked, and every
// <details> open flag. Each later acquire() restores that snapshot,
// zeroes the fetch counter, then runs the caller's resetScript inside
// the window to reset in-memory state the snapshot cannot see (cached
// `preferences`, `conv.messages`, re-rendering pickers/summaries whose
// text the previous test mutated). DOM structure and element listeners
// are never touched — that is what makes reuse safe — so a test that
// appends/removes DOM nodes must undo it in resetScript (see the traces
// harness) or keep using a fresh JSDOM. close() is a no-op reset marker
// kept for drop-in compatibility with the old per-test harness shape;
// the window intentionally outlives individual tests in the file.
// deno-lint-ignore-file no-explicit-any
import { createRequire } from "node:module";
import vm from "node:vm";

let cached: any | undefined;

export function loadJsdom(): any {
  if (cached !== undefined) return cached;
  try {
    cached = createRequire(import.meta.url)("jsdom");
  } catch {
    try {
      cached = createRequire("/tmp/tools/package.json")("jsdom");
    } catch {
      cached = null;
    }
  }
  return cached;
}

// ---- cached UI sources + compiled scripts -------------------------------
// Slice sources never change during a test run; reading + compiling them
// per harness was part of the per-test tax even where JSDOM reuse is not
// safe. vm.Script objects are context-independent and reusable.

const sourceCache = new Map<string, Promise<string>>();
export function readUiSource(path: string): Promise<string> {
  let hit = sourceCache.get(path);
  if (!hit) {
    hit = Deno.readTextFile(new URL(`../${path}`, import.meta.url));
    sourceCache.set(path, hit);
  }
  return hit;
}

const scriptCache = new Map<string, Promise<vm.Script>>();
export function compiledUiScript(path: string): Promise<vm.Script> {
  let hit = scriptCache.get(path);
  if (!hit) {
    hit = readUiSource(path).then((src) => new vm.Script(src, { filename: path }));
    scriptCache.set(path, hit);
  }
  return hit;
}

export async function runUiSlices(ctx: vm.Context, paths: string[]): Promise<void> {
  for (const path of paths) (await compiledUiScript(path)).runInContext(ctx);
}

// ---- shared harness-with-reset ------------------------------------------

export interface SharedUiHarness {
  dom: any;
  w: any;
  ctx: vm.Context;
  run: (expr: string) => any;
  doc: any;
  fetchCalls: unknown[];
  close: () => void;
}

export interface SharedUiHarnessOptions {
  /** Full page markup (usually index.html). */
  html: string;
  /** UI slice paths evaluated once, in order, in the window context. */
  slices: string[];
  /** Fetch handler; every call is counted in harness.fetchCalls. */
  fetch?: (url: string) => Promise<Response> | Response;
  /** Extra window stubs installed before slices evaluate. */
  setup?: (w: any) => void;
  /** In-window script run on every re-acquire to reset in-memory state. */
  resetScript?: string;
}

const defaultFetch = () =>
  new Response(JSON.stringify({ data: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function installWindowStubs(w: any, fetchImpl: (url: string) => Promise<Response> | Response): void {
  w.TextEncoder = TextEncoder;
  w.TextDecoder = TextDecoder;
  w.Response = globalThis.Response;
  w.Request = globalThis.Request;
  w.Headers = globalThis.Headers;
  w.AbortController = globalThis.AbortController;
  w.AbortSignal = globalThis.AbortSignal;
  if (!w.crypto?.randomUUID) {
    Object.defineProperty(w, "crypto", { value: globalThis.crypto, configurable: true });
  }
  w.matchMedia = () => ({
    matches: false,
    media: "",
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.Element.prototype.scrollIntoView = function () {};
  w.fetch = fetchImpl;
}

interface Snapshot {
  storage: Array<[string, string]>;
  controls: Array<{ value: string; checked: boolean }>;
  detailsOpen: boolean[];
}

function takeSnapshot(w: any): Snapshot {
  const storage: Array<[string, string]> = [];
  for (let i = 0; i < w.localStorage.length; i++) {
    const k = w.localStorage.key(i);
    if (k !== null) storage.push([k, w.localStorage.getItem(k) ?? ""]);
  }
  return {
    storage,
    controls: [...w.document.querySelectorAll("input, select, textarea")].map((el: any) => ({
      value: el.value,
      checked: !!el.checked,
    })),
    detailsOpen: [...w.document.querySelectorAll("details")].map((el: any) => el.open),
  };
}

function restoreSnapshot(w: any, snap: Snapshot): void {
  w.localStorage.clear();
  for (const [k, v] of snap.storage) w.localStorage.setItem(k, v);
  const controls = [...w.document.querySelectorAll("input, select, textarea")];
  controls.forEach((el: any, i: number) => {
    const saved = snap.controls[i];
    if (!saved) return;
    if (el.value !== saved.value) el.value = saved.value;
    if (!!el.checked !== saved.checked) el.checked = saved.checked;
  });
  [...w.document.querySelectorAll("details")].forEach((el: any, i: number) => {
    if (snap.detailsOpen[i] !== undefined) el.open = snap.detailsOpen[i];
  });
}

/**
 * One JSDOM/window per caller, reset between tests (see header for the
 * contract). Returns an async acquire function with the same shape the
 * per-test harnesses had, so call sites only swap their factory.
 */
export function createSharedUiHarness(
  jsdom: any,
  opts: SharedUiHarnessOptions,
): () => Promise<SharedUiHarness> {
  let built: Promise<{ harness: SharedUiHarness; snapshot: Snapshot }> | null = null;
  let firstAcquire = true;

  const build = async () => {
    const { JSDOM } = jsdom;
    const dom = new JSDOM(opts.html, {
      url: "https://router.test/",
      runScripts: "outside-only",
      pretendToBeVisual: true,
    });
    const w = dom.window as any;
    const fetchCalls: unknown[] = [];
    const handler = opts.fetch ?? defaultFetch;
    installWindowStubs(w, async (url: string) => {
      fetchCalls.push(url);
      return await handler(String(url));
    });
    opts.setup?.(w);
    const ctx = dom.getInternalVMContext();
    await runUiSlices(ctx, opts.slices);
    // Let async init (component-map fetch, model list) settle before the
    // snapshot, exactly as a fresh harness would present it to a test.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const harness: SharedUiHarness = {
      dom,
      w,
      ctx,
      run: (expr: string) => vm.runInContext(expr, ctx),
      doc: w.document,
      fetchCalls,
      close: () => {},
    };
    return { harness, snapshot: takeSnapshot(w) };
  };

  return async () => {
    built ??= build();
    const { harness, snapshot } = await built;
    if (firstAcquire) {
      firstAcquire = false;
      // Boot fetch calls are part of setup, not of the first test.
      harness.fetchCalls.length = 0;
      return harness;
    }
    restoreSnapshot(harness.w, snapshot);
    harness.fetchCalls.length = 0;
    if (opts.resetScript) harness.run(opts.resetScript);
    await new Promise((r) => setTimeout(r, 0));
    return harness;
  };
}
