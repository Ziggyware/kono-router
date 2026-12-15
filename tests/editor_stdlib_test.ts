import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
// deno-lint-ignore no-explicit-any
type Any = any;
const ctx = vm.createContext({ console });
vm.runInContext(await readFile("ui/editor-stdlib.js", "utf8"), ctx);
const core = (ctx as Any).editorStdlibCore as Any;

const LIB = `
/** A promise for a value. */
interface Promise<T> {
    /** Attaches callbacks. */
    then<TResult>(onfulfilled?: (value: T) => TResult): Promise<TResult>;
    readonly [Symbol.toStringTag]: string;
}
declare var Promise: PromiseConstructor;
interface PromiseConstructor {
    new <T>(executor: (resolve: (value: T) => void) => void): Promise<T>;
    all<T>(values: Iterable<T>): Promise<T[]>;
}
declare function fetch(input: string): Promise<Response>;
type ID = string | number;
declare module "node:fs" {
    export function readFile(path: string): void;
}
`;

Deno.test("stdlib browser parses top-level declarations and members", () => {
  const index = core.stdlibParse(LIB);
  const names = index.entries.map((e: Any) => (e.parent ? e.parent + "." : "") + e.name);
  for (const want of ["Promise", "Promise.then", "PromiseConstructor", "PromiseConstructor.all", "fetch", "ID", "node:fs"]) {
    assert(names.includes(want), `missing ${want}: ${names.join(",")}`);
  }
  const promise = index.entries.find((e: Any) => e.name === "Promise" && e.kind === "interface");
  assert(promise.doc.includes("A promise"), "doc summary captured");
});

Deno.test("stdlib browser search ranks exact, filters kind, declaration text", () => {
  const index = core.stdlibParse(LIB);
  const hits = core.stdlibSearch(index, "promise");
  assert(hits.items[0].name === "Promise", "exact name first");
  const methods = core.stdlibSearch(index, "then", "method");
  assert(methods.total === 1 && methods.items[0].parent === "Promise", "kind filter + member");
  const decl = core.stdlibDeclaration(index, hits.items[0]);
  assert(decl.includes("interface Promise<T>") && decl.includes("then<TResult>"), "full declaration");
  const browse = core.stdlibSearch(index, "");
  assert(browse.items.every((e: Any) => !e.parent), "empty query browses top level");
});

Deno.test("stdlib browser wired into editor commands and page", async () => {
  const html = await readFile("index.html", "utf8");
  const commands = await readFile("ui/editor-ide-commands.js", "utf8");
  assert(html.includes("/ui/editor-stdlib.js"), "script loaded");
  assert(html.indexOf("editor-stdlib.js") < html.indexOf("editor-ide-commands.js"), "loaded before commands");
  assert(commands.includes("Browse standard libraries"), "editor command present");
  assert(core.STDLIB_LIBRARIES.length === 3, "browser/es5/dom libraries");
});
