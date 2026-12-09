import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const origin = process.env.KONO_UI_URL || 'http://127.0.0.1:8000';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
try {
  await page.goto(origin);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => go('tools'));
    const category = await page.locator('#tool-cats').evaluate(el => {
      const rect = el.getBoundingClientRect(), button = el.querySelector('button').getBoundingClientRect();
      return { height: rect.height, top: rect.top, bottom: rect.bottom, buttonTop: button.top, buttonBottom: button.bottom };
    });
    assert(category.height >= 46 && category.buttonTop >= category.top && category.buttonBottom <= category.bottom, `category tabs are fully visible at ${width}px: ${JSON.stringify(category)}`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no page overflow at ${width}px`);
    await page.evaluate(() => go('traces'));
    assert.equal(await page.locator('.trace-list-empty strong').textContent(), 'No traces yet');
    assert(await page.locator('.trace-list-empty').isVisible());
    assert(await page.locator('#tload').isVisible());
  }
  assert.deepEqual(errors, []);
  console.log('tool layout and trace empty state checks passed');
} finally { await browser.close(); }
