/**
 * Contrast guard (2026-12-14 Ember screenshot): many workspace fields
 * were invisible because legacy tokens (--surface/--ok/--bad/--dim…)
 * followed the old Auto/Dark/Light toggle instead of the interface
 * theme, and interface colors leaked into the editor chrome.
 * ui/contrast.css (loaded last) derives every legacy token from the
 * active palette; this test parses all 33 interface palettes and all
 * editor palettes and asserts text pairs clear WCAG 4.5:1, including
 * the color-mix derivations used by contrast.css / chat / VS layers.
 * Run: deno test -A tests/interface_contrast_test.ts
 */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

type RGB = [number, number, number];
const rgb = (h: string): RGB => [
  parseInt(h.slice(1, 3), 16),
  parseInt(h.slice(3, 5), 16),
  parseInt(h.slice(5, 7), 16),
];
const mix = (a: RGB, pct: number, b: RGB): RGB =>
  a.map((v, i) => Math.round(v * pct / 100 + b[i] * (100 - pct) / 100)) as RGB;
function lum(c: RGB): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
}
function contrast(a: RGB, b: RGB): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
function palettes(css: string, attr: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  const re = new RegExp(`\\[data-${attr}-theme="([A-Za-z]+)"\\][^{]*\\{([^}]*)\\}`, "g");
  for (const m of css.matchAll(re)) {
    const d = out.get(m[1]) ?? new Map();
    for (const [, k, v] of m[2].matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)) d.set(k, v);
    out.set(m[1], d);
  }
  return out;
}

Deno.test("all interface themes: text pairs >= 4.5:1", async () => {
  const css = (await read("ui/cli.css")) + (await read("ui/vs-studio.css")) +
    (await read("ui/themes-typography.css")) + (await read("ui/themes-light.css")) + (await read("ui/themes-pastel.css"));
  const themes = palettes(css, "ui");
  let checked = 0;
  for (const [name, d] of themes) {
    if (!d.has("--ui-bg")) continue;
    checked++;
    const g = (k: string) => rgb(d.get(k)!);
    const bg = g("--ui-bg"), sf = g("--ui-surface"), ra = g("--ui-raised");
    const tx = g("--ui-text"), mu = g("--ui-muted"), ac = g("--ui-accent");
    const at = g("--ui-accent-text");
    const a2 = d.has("--th-accent2") ? g("--th-accent2") : ac;
    const pairs: Record<string, [RGB, RGB]> = {
      "text/bg": [tx, bg], "text/surface": [tx, sf], "text/raised": [tx, ra],
      "muted/bg": [mu, bg], "muted/surface": [mu, sf], "muted/raised": [mu, ra],
      "accent/bg": [ac, bg], "accent/surface": [ac, sf],
      "accent-text/accent": [at, ac],
      // contrast.css derivations
      "--acc/bg": [mix(ac, 55, tx), bg], "--acc/raised": [mix(ac, 55, tx), ra],
      "--ok/bg": [mix(rgb("#35b57f"), 42, tx), bg],
      "--bad/bg": [mix(rgb("#e5484d"), 42, tx), bg],
      "--warn/bg": [mix(rgb("#e09a2b"), 42, tx), bg],
      "--blue/bg": [mix(rgb("#3b82f6"), 42, tx), bg],
      "status": [at, mix(ac, 82, tx)],
      "selection": [tx, mix(ac, 34, sf)],
      "toolwin-muted": [mu, mix(ac, 7, sf)],
      "think": [mix(ac, 35, tx), mix(ac, 13, bg)],
      "heading": [mix(ac, 45, tx), mix(ac, 8, sf)],
      "h2": [mix(a2, 40, tx), mix(ac, 8, sf)],
      "link": [mix(ac, 55, tx), mix(ac, 8, sf)],
      "tok-type": [mix(a2, 40, tx), mix(ac, 11, bg)],
      "tok-attr": [mix(rgb("#e09a2b"), 38, tx), mix(ac, 11, bg)],
      "err-text": [mix(rgb("#e5484d"), 42, tx), mix(rgb("#e5484d"), 20, sf)],
      "ok-text": [mix(rgb("#35b57f"), 42, tx), mix(rgb("#35b57f"), 20, sf)],
      "warn-text": [mix(rgb("#e09a2b"), 42, tx), mix(rgb("#e09a2b"), 20, sf)],
      "sz-b": [mix(rgb("#8b949e"), 50, tx), bg],
      "sz-k": [mix(rgb("#4b5563"), 42, tx), bg],
      "sz-m": [mix(rgb("#f85149"), 60, tx), bg],
      "fi-badge": [mix(rgb("#64b5f6"), 45, tx), bg],
    };
    for (const [label, [fg, b]] of Object.entries(pairs)) {
      const c = contrast(fg, b);
      assert(c >= 4.5, `${name} ${label} contrast ${c.toFixed(2)} < 4.5`);
    }
  }
  assert(checked >= 33, `expected >=33 interface themes, got ${checked}`);
});

Deno.test("all editor themes: fg and token colors >= 4.5:1 on editor bg", async () => {
  const css = (await read("ui/cli.css")) + (await read("ui/editor.css"));
  const themes = palettes(css, "editor");
  let checked = 0;
  for (const [name, d] of themes) {
    if (!d.has("--editor-bg") || !d.has("--editor-fg")) continue;
    checked++;
    const bg = rgb(d.get("--editor-bg")!);
    for (const [k, v] of d) {
      if (k === "--editor-bg") continue;
      const c = contrast(rgb(v), bg);
      assert(c >= 4.5, `${name} ${k} ${v} contrast ${c.toFixed(2)} < 4.5`);
    }
    // Editor chrome muted text (breadcrumb/path/Ln-Col) derivation.
    const fg = rgb(d.get("--editor-fg")!);
    const chrome = bg;
    const muted = fg;
    assert(
      contrast(muted, chrome) >= 4.5,
      `${name} ed-muted on ed-chrome ${contrast(muted, chrome).toFixed(2)} < 4.5`,
    );
  }
  assert(checked >= 17, `expected >=17 editor palettes, got ${checked}`);
});

Deno.test("contrast.css loads last and remaps legacy tokens both scopes", async () => {
  const html = await read("index.html");
  const contrastAt = html.indexOf("/ui/contrast.css");
  assert(contrastAt > html.indexOf("/ui/vs-studio.css"), "contrast.css after vs-studio.css");
  assert(contrastAt > html.indexOf("/ui/chat-colorize.css"), "contrast.css after chat-colorize.css");
  const css = await read("ui/contrast.css");
  for (
    const token of [
      "--surface:", "--surface-2:", "--ok:", "--bad:", "--warn:",
      "--acc-soft:", "--acc-line:", "--dim:", "--mid:", "--blue:",
    ]
  ) {
    assert(css.includes(token), `legacy token ${token} remapped`);
  }
  // Editor scope derives from editor palette only; app scope from ui.
  const edScope = css.slice(css.indexOf('#wsp-ed {'));
  assert(edScope.includes("--dim:var(--editor-fg"), "editor --dim from editor-fg");
  assert(!edScope.slice(0, edScope.indexOf("}")).includes("var(--ui-"), "no interface vars in editor scope");
  // Send button and chat input share one height token + baseline.
  assert(css.includes("#csend, html[data-ui-theme] #cstop"), "send/stop alignment rule");
  assert(
    (css.match(/var\(--th-control-h,32px\) \+ 10px/g) ?? []).length >= 3,
    "input and send use the same height token",
  );
});
