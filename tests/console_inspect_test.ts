import { assert, assertEquals } from "jsr:@std/assert@1";

// DevTools-style console inspection: serializer node tree + wiring.
async function loadInspect() {
  const src = await Deno.readTextFile("ui/console-inspect.js");
  const fn = new Function(`${src}; return { konoInspect, KONO_INSPECT_SRC };`);
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  g.document = { createElement: () => ({}) };
  try { return fn() as { konoInspect: (v: unknown) => any; KONO_INSPECT_SRC: string }; }
  finally { g.document = prevDoc; }
}

Deno.test("inspect: objects list all fields incl non-enumerable, symbols, getters, prototype", async () => {
  const { konoInspect } = await loadInspect();
  class Point { x = 1; y = 2; dist() { return 3; } }
  const sym = Symbol("tag");
  const o: Record<string | symbol, unknown> = new Point() as never;
  Object.defineProperty(o, "hidden", { value: 42, enumerable: false });
  o[sym] = "s";
  Object.defineProperty(o, "boom", { enumerable: true, get() { throw new Error("nope"); } });
  const n = konoInspect(o);
  assertEquals(n.c, "Point");
  const keys = n.e.map((e: any[]) => e[0]);
  for (const k of ["x", "y", "hidden", "Symbol(tag)", "boom", "[[Prototype]]"]) assert(keys.includes(k), k);
  const hidden = n.e.find((e: any[]) => e[0] === "hidden");
  assert(hidden[2].includes("n") && hidden[1].p === "42");
  const boom = n.e.find((e: any[]) => e[0] === "boom");
  assert(boom[2].includes("g") && boom[1].p.includes("getter threw"));
  const proto = n.e.find((e: any[]) => e[0] === "[[Prototype]]");
  assert(proto[1].e.some((e: any[]) => e[0] === "dist"), "prototype methods listed");
});

Deno.test("inspect: arrays, functions, errors, map/set, circular, primitives", async () => {
  const { konoInspect } = await loadInspect();
  const arr = konoInspect([1, "two", { three: 3 }]);
  assertEquals(arr.t, "array");
  assertEquals(arr.n, 3);
  assert(arr.e.some((e: any[]) => e[0] === "length" && e[1].p === "3"));
  function namedFn(a: number) { return a; }
  const fn = konoInspect(namedFn);
  assertEquals(fn.t, "function");
  assert(fn.p.includes("namedFn") && fn.s.includes("return a"));
  const err = konoInspect(new TypeError("bad type"));
  assertEquals(err.t, "error");
  assert(err.p.includes("TypeError: bad type") && err.s.includes("TypeError"));
  const map = konoInspect(new Map([[ { id: 1 }, "v" ]]));
  assertEquals(map.t, "map");
  assert(map.e[0][3], "map key node present");
  const set = konoInspect(new Set([1, 2]));
  assertEquals(set.t, "set");
  assertEquals(set.n, 2);
  const circ: Record<string, unknown> = { name: "c" };
  circ.self = circ;
  const cn = konoInspect(circ);
  assertEquals(cn.e.find((e: any[]) => e[0] === "self")[1].t, "circular");
  assertEquals(konoInspect(undefined).t, "undefined");
  assertEquals(konoInspect(10n).p, "10n");
  assertEquals(konoInspect(new Uint8Array([1, 2, 3])).t, "typedarray");
  assertEquals(konoInspect(Promise.resolve(1)).t, "promise");
  // Node tree is cloneable (postMessage-safe): no functions/symbols inside.
  const round = JSON.parse(JSON.stringify(konoInspect({ a: [1, { b: namedFn }], e: new Error("x") })));
  assertEquals(round.e[0][1].t, "array");
});

Deno.test("inspect: wired into bridge, prelude, console rows, REPL", async () => {
  const bridge = await Deno.readTextFile("ui/studio-generate.js");
  assert(bridge.includes("${KONO_INSPECT_SRC}") && bridge.includes("values:"));
  const prelude = await Deno.readTextFile("ui/workspace-prelude.js");
  assert(prelude.includes("${KONO_INSPECT_SRC}") && prelude.includes("node: konoInspect(out)"));
  const runner = await Deno.readTextFile("ui/workspace-runner.js");
  assert(runner.includes("conValuesEl(d.values)"));
  const recipes = await Deno.readTextFile("ui/workspace-kit-recipes.js");
  assert(recipes.includes("conValueEl(node)") && recipes.includes("d.node"));
  const html = await Deno.readTextFile("index.html");
  assert(html.indexOf("console-inspect.js") < html.indexOf("studio-generate.js"), "serializer loads before bridge");
  assert(html.indexOf("console-inspect.css") < html.indexOf("polish.css"), "inspect css before polish");
});
