/** Language/file integrity: HTML in .html, CSS in .css, JS in .js,
 *  TS in .ts — references resolve, ids unique, everything parses. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const root = new URL("../", import.meta.url);
const read = (p: string) => Deno.readTextFile(new URL(p, root));

Deno.test("index.html: refs exist, ids unique, no inline script/handlers", async () => {
  const html = await read("index.html");
  const refs = [...html.matchAll(/(?:src|href)="(\/ui\/[^"]+)"/g)].map((m) => m[1].slice(1));
  assert(refs.length > 100, "asset refs present");
  for (const ref of refs) {
    const st = await Deno.stat(new URL(ref, root)).catch(() => null);
    assert(st?.isFile, `referenced asset exists: ${ref}`);
  }
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert(new Set(ids).size === ids.length, "ids unique");
  assert(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), "no inline script — JS lives in .js");
  assert(!/<style[\s>]/.test(html), "no inline style block — CSS lives in .css");
  assert(!/\son[a-z]+="/.test(html), "no inline event handlers");
});

Deno.test("css files: balanced braces outside comments/strings", async () => {
  for await (const e of Deno.readDir(new URL("ui/", root))) {
    if (!e.name.endsWith(".css")) continue;
    const css = (await read("ui/" + e.name))
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/g, '""');
    let depth = 0;
    for (const ch of css) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      assert(depth >= 0, `${e.name}: closing brace without open`);
    }
    assert(depth === 0, `${e.name}: balanced braces (depth ${depth})`);
  }
});

Deno.test("js files parse as JS (no TS syntax in .js)", async () => {
  const bad: string[] = [];
  for await (const e of Deno.readDir(new URL("ui/", root))) {
    if (!e.name.endsWith(".js")) continue;
    const src = await read("ui/" + e.name);
    try {
      // Module syntax (import/export) is valid JS too: strip-free parse
      // via Function covers classic scripts; fall back to a module
      // parse through data: import for the rest.
      new Function(src);
    } catch {
      try {
        await import("data:text/javascript," + encodeURIComponent(src));
      } catch (err) {
        // Runtime errors (missing globals) still prove it parsed;
        // only SyntaxError is an integrity failure.
        if (err instanceof SyntaxError) bad.push(`${e.name}: ${err.message}`);
      }
    }
  }
  assert(bad.length === 0, "unparseable JS:\n" + bad.join("\n"));
});
