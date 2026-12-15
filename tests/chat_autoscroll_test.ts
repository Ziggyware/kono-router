/** Chat autoscroll: newest events always land at the exact bottom.
 * Regression for the offset bug — the old near-bottom gate plus
 * scroll-behavior:smooth left the newest row above the bottom edge,
 * chasing a target that grew with every streamed paint. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

type Listener = (e: { target?: { tagName?: string } }) => void;

function harness(scrollPref = true) {
  const listeners = new Map<string, Listener[]>();
  const thread: { scrollHeight: number; clientHeight: number; scrollTop: number; addEventListener: (type: string, fn: Listener) => void } = {
    scrollHeight: 2000,
    clientHeight: 500,
    scrollTop: 0,
    addEventListener(type: string, fn: Listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
  };
  const frames = new Map<number, () => void>();
  let nextFrame = 1;
  const resizeCallbacks: Array<() => void> = [];
  const sandbox: Record<string, unknown> = {
    $: () => thread,
    preferences: { scroll: scrollPref },
    requestAnimationFrame: (fn: () => void) => {
      const id = nextFrame++;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    document: { fonts: { ready: Promise.resolve() } },
    ResizeObserver: class {
      constructor(fn: () => void) { resizeCallbacks.push(fn); }
      observe() {}
    },
  };
  const flushFrames = () => {
    for (let round = 0; round < 4 && frames.size; round++) {
      const pending = [...frames.values()];
      frames.clear();
      for (const fn of pending) fn();
    }
  };
  const fire = (type: string, e: { target?: { tagName?: string } } = {}) => {
    for (const fn of listeners.get(type) ?? []) fn(e);
  };
  return { thread, sandbox, flushFrames, fire, resizeCallbacks };
}

async function loadPin(scrollPref = true) {
  const src = await read("ui/chat-render.js");
  const block = src.slice(0, src.indexOf("function answeredIds"));
  assert(block.includes("function pinThreadToBottom"), "pin block present");
  const h = harness(scrollPref);
  const run = new Function(
    ...Object.keys(h.sandbox),
    `${block}\nreturn { pinThreadToBottom, threadBottomGap, nearBottom };`,
  );
  const api = run(...Object.values(h.sandbox)) as {
    pinThreadToBottom: (force?: boolean) => void;
    threadBottomGap: () => number;
    nearBottom: () => boolean;
  };
  return { ...h, ...api };
}

Deno.test("autoscroll: pin lands exact bottom even from far up", async () => {
  const h = await loadPin();
  h.thread.scrollTop = 0; // reader far above the end; newest still wins
  h.pinThreadToBottom();
  assert(h.thread.scrollTop === 1500, `exact bottom, got ${h.thread.scrollTop}`);
  assert(h.threadBottomGap() === 0, "zero gap");
});

Deno.test("autoscroll: late layout growth re-pins, no offset", async () => {
  const h = await loadPin();
  h.pinThreadToBottom();
  h.thread.scrollHeight = 2600; // image/timeline growth after paint
  h.flushFrames();
  assert(h.thread.scrollTop === 2100, `re-pinned after growth, got ${h.thread.scrollTop}`);
  assert(h.threadBottomGap() === 0, "zero gap after growth");
});

Deno.test("autoscroll: deliberate scroll up cancels pending re-pin", async () => {
  const h = await loadPin();
  h.pinThreadToBottom();
  h.thread.scrollTop = 400; // user (or conversation restore) moves up
  h.fire("scroll");
  h.flushFrames();
  assert(h.thread.scrollTop === 400, `not yanked back, got ${h.thread.scrollTop}`);
});

Deno.test("autoscroll: Follow off opts out, explicit force still pins", async () => {
  const h = await loadPin(false);
  h.pinThreadToBottom();
  assert(h.threadBottomGap() === 1500, "follow off: no pin");
  h.pinThreadToBottom(true);
  assert(h.threadBottomGap() === 0, "forced pin (send/jump) lands bottom");
});

Deno.test("autoscroll: resize and image load keep bottom flush", async () => {
  const h = await loadPin();
  h.pinThreadToBottom();
  h.flushFrames();
  h.thread.clientHeight = 300; // composer grew; bottom edge moved
  for (const fn of h.resizeCallbacks) fn();
  assert(h.thread.scrollTop === 1700, `resize re-pin, got ${h.thread.scrollTop}`);
  h.thread.scrollHeight = 2400; // image finished loading
  h.fire("load", { target: { tagName: "IMG" } });
  h.flushFrames();
  assert(h.threadBottomGap() === 0, "image load re-pin, zero gap");
});

Deno.test("autoscroll: every event path pins; no smooth chase anywhere", async () => {
  for (const f of ["ui/chat-complete.js", "ui/runs-banner.js", "ui/ui2-nav.js", "ui/workspace-kit.js"]) {
    const src = await read(f);
    assert(src.includes("pinThreadToBottom"), `${f} pins newest to bottom`);
    assert(!src.includes("nearBottom()"), `${f} has no near-bottom gate`);
    assert(!/(?:thread|th)\.scrollTop\s*=\s*(?:thread|th)\.scrollHeight/.test(src), `${f} no raw scrollHeight pin`);
  }
  const nav = await read("ui/ui2-nav.js");
  assert(!/threadEl\.scrollTo\(\{[^}]*scrollHeight[^}]*smooth/.test(nav), "jump-to-latest is instant, not smooth");
  const cli = await read("ui/cli.css");
  assert(!cli.includes("scroll-behavior:smooth"), "thread never smooth-scrolls");
  assert(cli.includes("#thread { position:relative; z-index:1; scroll-behavior:auto; }"), "thread pin is instant");
});
