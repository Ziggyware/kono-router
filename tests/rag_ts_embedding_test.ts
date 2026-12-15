// Rich TypeScript embeddings: base types, type functions/properties/
// members, globals, several facets per item, full context, no empties.
import {
  buildTypeScriptChunks,
  embeddingContextFor,
  extractTypeScriptItems,
} from "../toolbox/rag-ts.ts";
import { buildFileChunks } from "../toolbox/rag-live.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const SRC = `
export interface Shape { area(): number; readonly name: string; }
export interface Circle extends Shape { radius: number; }
export type Handler = (input: Circle) => Promise<Shape>;
export type Config = { retries: number; onError: Handler; nested: { deep: boolean } };
export class Widget implements Shape {
  name = "w";
  constructor(private size: number) {}
  area(): number { return this.size; }
  get label(): string { return this.name; }
}
export enum Mode { Fast, Slow }
export const makeWidget = (size: number): Widget => new Widget(size);
export const LIMIT: number = 10;
declare global {
  interface Window { konoReady: boolean; }
  var konoVersion: string;
  function konoBoot(): void;
}
export namespace Util { export function helper(): number { return 1; } }
const used = makeWidget(LIMIT);
`;

Deno.test("ts items: base types, members, type functions, globals", async () => {
  const items = await extractTypeScriptItems("src/shapes.ts", SRC);
  const byName = new Map(items.map((i) => [i.name, i]));
  assert(byName.get("Circle")?.baseTypes.join(" ").includes("extends Shape"), "base type");
  assert(byName.get("Widget")?.baseTypes.join(" ").includes("implements Shape"));
  assert(byName.get("Handler")?.kind === "type-function", "type function");
  assert(byName.has("Circle.radius"), "type property");
  assert(byName.has("Config.onError") && byName.has("Config.nested.deep"), "nested members");
  assert(byName.has("Widget.area") && byName.has("Widget.label") && byName.has("Widget.constructor"));
  assert(byName.has("Mode.Fast"), "enum member");
  assert(byName.has("makeWidget") && byName.has("LIMIT"), "globals of module");
  assert(byName.get("global.Window.konoReady")?.global, "declare global member");
  assert(byName.get("global.konoVersion")?.kind === "global-member");
  assert(byName.get("global.konoBoot")?.kind === "global-function");
  assert(byName.has("Util.helper"), "namespace member");
});

Deno.test("ts chunks: several facets per item with full context", async () => {
  const chunks = await buildTypeScriptChunks(
    "github/ziggyware-kono/src/shapes.ts",
    SRC,
    { namespace: "ts-test", fileSha: "sha-ts" },
  );
  assert(chunks.length > 40, `several per item: ${chunks.length}`);
  const circle = chunks.filter((c) => c.links.symbol === "Circle");
  const facets = new Set(circle.map((c) => (c.meta as { facet: string }).facet));
  for (const f of ["identity", "types", "members", "implementation", "relations"]) {
    assert(facets.has(f), `Circle facet ${f}`);
  }
  const types = circle.find((c) => (c.meta as { facet: string }).facet === "types")!;
  assert(types.text.includes("base types: extends Shape"));
  assert(
    types.text.startsWith(
      "github/ziggyware-kono + ziggyware-kono + github/ziggyware-kono/src/shapes.ts + shapes.ts + (interface Circle extends Shape (exported) · types)",
    ),
    `context line: ${types.text.split("\n")[0]}`,
  );
  const ctx = (types.meta as { context: Record<string, string> }).context;
  assert(ctx.solution === "github/ziggyware-kono" && ctx.project === "ziggyware-kono");
  assert(ctx.filename === "shapes.ts" && ctx.descriptor.includes("Circle"));
  assert(chunks.every((c) => /[\p{L}\p{N}]/u.test(c.text)), "no empty chunks");
  const ids = new Set(chunks.map((c) => c.id));
  assert(ids.size === chunks.length, "unique chunk ids");
});

Deno.test("empty documents are never indexed; live path uses rich TS", async () => {
  assert((await buildTypeScriptChunks("a.ts", "  \n // \n", { namespace: "t" })).length === 0);
  assert((await buildFileChunks("t", "src/empty.ts", "   \n", "sha")).length === 0);
  const live = await buildFileChunks("t", "src/shapes.ts", SRC, "sha-live");
  assert(live.length > 40 && live.some((c) => c.text.includes("global.Window.konoReady")));
  assert(embeddingContextFor("src/a.ts", "function a").project === "src");
});
