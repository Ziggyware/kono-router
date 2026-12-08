import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { checkEditorVisual } from './editor_visual_checks.mjs';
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
const ready = () => page.waitForSelector('.sem-token[data-symbol]');
try {
  await page.goto(origin); await open('sample.ts', source); await ready();
  assert.match(await page.locator('.sem-status').textContent(), /ES5 core types/);
  assert.equal(await page.locator('#wi-hl code').textContent(), source + '\n');
  assert.equal(await page.locator('#wi-hl img').count(), 0, 'source is inert text');
  const symbols = await page.locator('.sem-name').evaluateAll((els) => els.filter((e) => e.textContent === 'total').map((e) => e.dataset.symbol));
  assert.equal(symbols[0], symbols[1]); assert.equal(symbols[2], symbols[3]); assert.notEqual(symbols[0], symbols[2]);
  await page.locator('#wi-ed').evaluate((ed) => { ed.setSelectionRange(5, 5); ed.dispatchEvent(new Event('select')); });
  assert.match(await page.locator('.sem-detail').textContent(), /type: number.*literal initializer: 12/);
  assert.equal(await page.locator('.sem-active').count(), 2);
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => setTheme(t), theme);
    const styles = await page.locator('.sem-name').first().evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, line: getComputedStyle(el).textDecorationStyle, width: el.getBoundingClientRect().width }));
    assert.notEqual(styles.bg, 'rgba(0, 0, 0, 0)'); assert.equal(styles.line, 'solid');
    assert(styles.width > 0);
  }
  await page.locator('.sem-legend button').click();
  assert.equal(await page.locator('.sem-name').first().evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
  await open('again.ts', source); await ready();
  assert.equal(await page.locator('.sem-legend button').getAttribute('aria-pressed'), 'false');
  await page.locator('.sem-legend button').click();
  await page.locator('#wi-ed').fill('const oldName = 1;');
  await page.locator('#wi-ed').fill('const latestName = 2;'); await ready();
  assert.equal(await page.locator('#wi-hl code').textContent(), 'const latestName = 2;\n');
  await page.locator('#wi-ed').fill('const broken =');
  await page.waitForFunction(() => document.querySelector('.sem-status').textContent.startsWith('Syntax only:'));
  assert.equal(await page.locator('.sem-token').count(), 0);
  await open('example.py', 'value = 12');
  assert.match(await page.locator('.sem-status').textContent(), /Syntax only/);
  await page.setViewportSize({ width: 390, height: 844 });
  await open('phone.ts', source); await ready();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await checkEditorVisual(page, open);
  assert.deepEqual(errors, []);
  console.log('semantic editor browser checks passed');
} finally { await browser.close(); }
