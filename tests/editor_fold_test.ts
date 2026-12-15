function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }
Deno.test("editor brace folding: regions, fold/expand round-trip, strings ignored", async () => {
  const src = await Deno.readTextFile(new URL("../ui/editor-fold.js", import.meta.url));
  const F = new Function(`${src}; return globalThis.EditorFold;`)() as any;
  const text = 'function a() {\n  const s = "{";\n  if (x) {\n    go();\n  }\n}\nconst o = { a: 1 };\n';
  const regions = F.regions(text);
  assert(regions.length === 2 && regions[0].start === 1 && regions[0].end === 6 && regions[1].start === 3, JSON.stringify(regions));
  const { view, hidden } = F.view(text, new Map([[1, 6]]));
  assert(view.includes("⋯ 5 folded lines ⋯") && !view.includes("go()"), view);
  const back = F.expand(view, hidden);
  assert(back.intact && back.text === text, "round-trip exact");
  const edited = F.expand(view.replace("const o", "const p"), hidden);
  assert(edited.intact && edited.text.includes("const p") && edited.text.includes("go()"), "edit outside fold kept");
});
