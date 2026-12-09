import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const origin = process.env.KONO_UI_URL || 'http://127.0.0.1:8000';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
let release;
const blocked = new Promise((resolve) => { release = resolve; });
await page.route('**/*', async (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== new URL(origin).origin) return route.abort();
  if (url.pathname.endsWith('/workspace-kit-status.js')) await blocked;
  if (url.pathname.startsWith('/v1/') || url.pathname === '/health') return route.fulfill({ contentType: 'application/json', body: '{}' });
  return route.continue();
});
try {
  await page.goto(origin, { waitUntil: 'commit' });
  await page.waitForFunction(() => typeof kitOnViewport === 'function');
  await page.evaluate(() => dispatchEvent(new Event('resize')));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  release();
  await page.waitForLoadState('load');
  await page.waitForFunction(() => typeof preferences !== 'undefined' && document.querySelector('#pref-send'));
  assert.equal(await page.evaluate(() => kit.booted), true, 'workspace boot must not be lost between script slices');
  assert.deepEqual(errors, []);
  assert.equal(await page.evaluate(() => typeof globalThis.wspKit.sync), 'function');
  console.log('delayed-script boot checks passed');
} finally { release(); await browser.close(); }
