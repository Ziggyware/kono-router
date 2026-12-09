/**
 * Reads a logical dashboard classic-script bundle (`ui/chat.js`, `ui/workspace-kit.js`, …)
 * by concatenating its physical slices (`ui/<name>.js` + `ui/<name>-<part>.js`) in the
 * exact `<script src="/ui/...">` order declared in `index.html`.
 *
 * Raw-source assertions and section-marker slices stay valid across cohesive splits.
 */
export function uiScriptOrder(html: string): string[] {
  return [...html.matchAll(/<script\s+src="\/(ui\/[A-Za-z0-9_-]+\.js)"><\/script>/g)].map((m) => m[1]);
}

export function uiBundleSlices(html: string, logical: string): string[] {
  const norm = logical.replace(/^\/?ui\//, "").replace(/\.js$/, "");
  const first = `ui/${norm}.js`;
  const re = new RegExp(`^ui/${norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[a-z0-9-]+\\.js$`);
  const ordered = uiScriptOrder(html);
  const idx = ordered.indexOf(first);
  if (idx < 0) throw new Error(`Logical UI bundle ${first} is not loaded by index.html`);
  const out = [first];
  for (let i = idx + 1; i < ordered.length; i++) if (re.test(ordered[i])) out.push(ordered[i]);
  return out;
}

export async function readUiBundle(logical: string): Promise<string> {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const slices = uiBundleSlices(html, logical);
  const parts = await Promise.all(slices.map((p) => Deno.readTextFile(new URL(`../${p}`, import.meta.url))));
  return parts.join("\n");
}
