/** No padding/margin over 4px in any loaded stylesheet or inline style.
 * Exceptions: margin:auto centering, editor gutter offset
 * (margin-left:var(--wi-gutter-width) — line-number geometry, not spacing),
 * safe-area env() additions, -20px half-size notch centering. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

function violations(name: string, text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:padding|margin)(?:-[a-z-]+)?\s*:\s*([^;}"]+)/g)) {
    const v = m[1];
    if (v.includes("var(--wi-gutter-width)")) continue;
    for (const t of v.matchAll(/(-?[\d.]+)px/g)) {
      const n = Number(t[1]);
      if (n > 4 || (n < -4 && n !== -20)) out.push(`${name}: ${m[0].trim()}`);
    }
    for (const t of v.matchAll(/([\d.]+)(?:rem|em)\b/g)) {
      if (Number(t[1]) > 0.25) out.push(`${name}: ${m[0].trim()}`);
    }
  }
  for (
    const m of text.matchAll(
      /--(?:sp-\d|field-pad-[xy]|row-pad-[xy]|th-msg-pad|th-msg-gap|th-(?:user|asst)-indent|wi-code-padding)\s*:\s*([^;}]+)/g,
    )
  ) {
    for (const t of m[1].matchAll(/(-?[\d.]+)(?:px|%)/g)) {
      if (Number(t[1]) > 4) out.push(`${name}: ${m[0].trim()}`);
    }
  }
  return out;
}

Deno.test("padding/margin capped at 4px in loaded CSS + index inline styles", async () => {
  const html = await read("index.html");
  const links = [...html.matchAll(/href="\/ui\/([\w-]+)\.css"/g)].map((m) => m[1]);
  assert(links.length > 10, "stylesheets found");
  const bad = violations("index.html", html);
  for (const name of links) bad.push(...violations(name + ".css", await read(`ui/${name}.css`)));
  assert(bad.length === 0, `over 4px:\n${bad.slice(0, 20).join("\n")}`);
});

Deno.test("editor textarea/highlight/mirror padding identical", async () => {
  const css = await read("ui/dashboard.css");
  const pad = (sel: string) => {
    const m = css.match(new RegExp(sel.replace(".", "\\.") + "\\s*\\{[^}]*padding:\\s*([^;]+);"));
    return m?.[1].trim();
  };
  const ta = pad(".wi-ed"), hl = pad(".wi-hl"), mirror = pad(".wi-line-mirror");
  assert(ta && ta === hl && hl === mirror, `editor padding mismatch ta=${ta} hl=${hl} mirror=${mirror}`);
});
