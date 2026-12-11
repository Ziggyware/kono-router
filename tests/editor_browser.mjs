import assert from 'node:assert/strict';
import { checkEditorVisual } from './editor_visual_checks.mjs';
// playwright-core lives in tools/browser (repo node_modules is Deno-managed);
// `deno task browser:editor` installs it there when missing.
let chromium;
try { ({ chromium } = await import('playwright-core')); }
catch { ({ chromium } = await import(new URL('../tools/browser/node_modules/playwright-core/index.mjs', import.meta.url))); }
const origin = process.env.KONO_UI_URL || 'http://127.0.0.1:8000';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.route('**/*', (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== new URL(origin).origin) return route.abort();
  if (url.pathname.startsWith('/v1/') || url.pathname === '/health') return route.fulfill({ contentType: 'application/json', body: '{}' });
  return route.continue();
});
const source = 'let total = 12;\ntotal += 2;\nfunction add(total: number) { return total + 1; }\nconst message = "<img src=x onerror=alert(1)>";\n';
async function open(path, text) {
  await page.evaluate(({ path, text }) => {
    wsp.open = true; wsp.tab = 'edit'; wsp.mtab = 'code'; wsp.editing = path; wsp.dirty = false; wsp.buffer = text;
    wsp.cache.set(path, { content: text });
    document.querySelector('#v-chat').classList.add('wsp-on');
    document.querySelector('#wsp').hidden = false; wspLayout(); wspRenderEditor(true);
  }, { path, text });
}
const ready = (needle) => page.waitForFunction((t) => document.querySelector('#wi-hl code')?.textContent?.includes(t), needle);
try {
  await page.goto(origin); await open('sample.ts', source); await ready('let total');
  assert.equal(await page.locator('.sem-panel').count(), 0, 'semantic panel removed');
  assert.equal(await page.locator('#semantic-global-dock').count(), 0, 'global dock removed');
  assert.equal(await page.locator('#wi-hl code').textContent(), source + ' ');
  assert.equal(await page.locator('#wi-hl img').count(), 0, 'source is inert text');
  await page.locator('#wi-ed').evaluate((ed) => { ed.setSelectionRange(5, 5); ed.dispatchEvent(new Event('select')); });
  assert.match(await page.locator('.wi-status').textContent(), /Ln 1, Col 6/);
  assert.equal(await page.locator('.wi-adorn-box.is-occurrence').count(), 4, 'plain occurrences of total highlighted');
  assert((await page.locator('.wi-caret-line').boundingBox())?.height > 0, 'caret line shown');
  // A modified file flashes its filename background in the tree.
  await page.evaluate(() => {
    if (!wsFiles.some((f) => f.path === 'sample.ts')) wsFiles.push({ path: 'sample.ts', bytes: 10, mime: 'text/typescript' });
    wsp.flash.add('sample.ts'); wspRenderTree();
  });
  assert.equal(await page.locator('.tr.flash .nm').count(), 1, 'changed file row flashes');
  assert.equal(await page.locator('.tr.flash .nm').textContent(), 'sample.ts');
  await page.evaluate(() => wspRenderTree());
  assert.equal(await page.locator('.tr.flash').count(), 0, 'flash clears after the render that shows it');
  // Toolbar dropdown: secondary actions live behind the ⋯ menu.
  assert.equal(await page.locator('#wi-menu').isHidden(), true, 'menu starts hidden');
  await page.locator('#wi-menu-btn').click();
  assert.equal(await page.locator('#wi-menu').isVisible(), true, 'menu opens');
  assert.equal(await page.locator('#wi-menu-btn').getAttribute('aria-expanded'), 'true');
  await page.locator('#wi-menu [data-e="actions"]').click();
  assert.equal(await page.locator('#wi-menu').isHidden(), true, 'menu closes after an action');
  await page.waitForSelector('.wi-smart-menu');
  assert.equal(await page.locator('.wi-smart-menu').isVisible(), true, 'smart actions menu opens from dropdown');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.wi-smart-menu').count(), 0, 'Escape closes smart menu');
  await page.locator('#wi-menu-btn').click();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#wi-menu').isHidden(), true, 'Escape closes dropdown');
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => setTheme(t), theme);
    assert((await page.locator('.wi-hl .hl-kw').first().boundingBox()).width > 0);
  }
  await page.locator('#wi-ed').fill('const oldName = 1;');
  await page.locator('#wi-ed').fill('const latestName = 2;'); await ready('latestName');
  assert.equal(await page.locator('#wi-hl code').textContent(), 'const latestName = 2; ');
  await page.locator('#wi-ed').fill('const broken =');
  await ready('const broken');
  assert((await page.locator('.wi-hl .hl-kw').count()) > 0, 'fallback highlight still renders incomplete code');
  // Smart actions: duplicate line, then move a line down.
  await page.locator('#wi-ed').fill('one\ntwo\nthree');
  await page.locator('#wi-ed').evaluate((ed) => { ed.focus(); ed.setSelectionRange(1, 1); });
  await page.keyboard.press('Control+Shift+D');
  assert.equal(await page.inputValue('#wi-ed'), 'one\none\ntwo\nthree');
  await page.locator('#wi-ed').evaluate((ed) => { ed.focus(); ed.setSelectionRange(9, 9); });
  await page.keyboard.press('Alt+ArrowDown');
  assert.equal(await page.inputValue('#wi-ed'), 'one\none\nthree\ntwo');
  // Smart paste reindents later lines to the caret line's indent.
  await page.locator('#wi-ed').fill('    x = 1');
  await page.locator('#wi-ed').evaluate((ed) => {
    ed.focus(); ed.setSelectionRange(ed.value.length, ed.value.length);
    const ev = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: { getData: () => 'a\n  b\n    c' } });
    ed.dispatchEvent(ev);
  });
  assert.equal(await page.inputValue('#wi-ed'), '    x = 1a\n      b\n        c');
  await open('example.py', 'value = 12'); await ready('value = 12');
  await page.setViewportSize({ width: 390, height: 844 });
  await open('phone.ts', source); await ready('let total');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await checkEditorVisual(page, open);
  assert.deepEqual(errors, []);
  console.log('editor adornment browser checks passed');
} finally { await browser.close(); }
