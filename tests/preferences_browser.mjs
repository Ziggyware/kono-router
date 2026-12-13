import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const origin = process.env.KONO_UI_URL || 'http://127.0.0.1:8000';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [], requests = [];
page.on('pageerror', (error) => errors.push(error.message));
await page.route('**/*', async (route) => {
  const request = route.request(), url = new URL(request.url());
  if (url.origin !== new URL(origin).origin) return route.abort();
  if (!url.pathname.startsWith('/v1/') && url.pathname !== '/health' && url.pathname !== '/timeout-test') return route.continue();
  if (url.pathname === '/timeout-test') await new Promise((resolve) => setTimeout(resolve, 150));
  if (url.pathname === '/v1/conversations/current' && request.method() === 'GET') return route.fulfill({ status: 404, body: '{}' });
  let result = {};
  if (url.pathname === '/v1/models') result = { data: [] };
  if (url.pathname === '/v1/chat/completions') {
    requests.push(request.postDataJSON());
    result = { choices: [{ message: { content: 'Verified answer.' }, finish_reason: 'stop' }] };
  }
  return route.fulfill({ contentType: 'application/json', body: JSON.stringify(result) });
});
try {
  await page.goto(origin);
  assert.deepEqual(await page.locator('#nav [data-v]').allTextContents(), ['Chat', 'Media', 'Tools', 'Traces']);
  for (const view of ['community', 'architect', 'plugins', 'catalog', 'lanes', 'endpoints', 'harvester', 'learning', 'ops', 'source', 'inspector']) {
    await page.evaluate((view) => go(view), view);
    assert.equal(await page.evaluate(() => current), 'chat');
  }
  await page.click('#cside');
  await page.selectOption('#pref-send', 'modifier');
  await page.selectOption('#pref-width', 'wide');
  await page.check('#pref-timestamps');
  await page.uncheck('#pref-drafts');
  await page.uncheck('#pref-spellcheck');
  await page.fill('#pref-deadlineWarningSeconds', '30');
  await page.locator('#pref-deadlineWarningSeconds').press('Tab');
  await page.uncheck('#pstream');
  await page.fill('#pref-deadlineWarningSeconds', '-1');
  await page.locator('#pref-deadlineWarningSeconds').press('Tab');
  assert.equal(await page.evaluate(() => preferences.deadlineWarningSeconds), 30);
  await page.reload();
  assert.equal(await page.inputValue('#pref-deadlineWarningSeconds'), '30');
  assert.equal(await page.inputValue('#pref-width'), 'wide');
  assert.equal(await page.evaluate(() => document.querySelector('#cinput').spellcheck), false);
  await page.evaluate(() => closeSettings());
  await page.fill('#cinput', 'Hello');
  await page.locator('#cinput').press('Enter');
  assert.equal(requests.length, 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('nk.draft')), null);
  await page.locator('#cinput').press('Control+Enter');
  await page.waitForSelector('.msg.a .message-time');
  assert.equal(requests.length, 1);
  assert.equal(await page.locator('.msg.u .message-time').count(), 1);
  const timeout = await page.evaluate(async () => {
    const native = AbortSignal.timeout;
    let observed;
    AbortSignal.timeout = (ms) => { observed = ms; return native(25); };
    try { await req('/timeout-test'); return { failed: false, observed }; }
    catch (error) { return { failed: error.name === 'TimeoutError', observed }; }
    finally { AbortSignal.timeout = native; }
  });
  assert.deepEqual(timeout, { failed: true, observed: 1800000 });
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const view of ['chat', 'media', 'tools', 'traces']) {
      await page.evaluate((view) => go(view), view);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${view} overflows at ${width}`);
    }
    await page.evaluate(() => { go('chat'); openSettings(); });
    assert((await page.locator('#side').boundingBox()).width <= width);
    await page.locator('#side [data-close]').focus();
    await page.keyboard.press('Shift+Tab');
    assert(await page.evaluate(() => document.querySelector('#side').contains(document.activeElement)));
    await page.keyboard.press('Escape');
    assert(await page.locator('#side').isHidden());
  }
  await page.evaluate(() => localStorage.setItem('nk.preferences', '{malformed'));
  await page.reload();
  assert.equal(await page.inputValue('#pref-deadlineWarningSeconds'), '10');
  assert.notEqual(await page.locator('#csend').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
  assert.deepEqual(errors, []);
  await page.evaluate(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = () => { throw Error(); }; persistPreferences(); Storage.prototype.setItem = set; });
  assert.match(await page.textContent('#preference-status'), /Not saved/);
  console.log('preferences browser checks passed');
} finally { await browser.close(); }
