import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const origin = process.env.KONO_UI_URL || 'http://127.0.0.1:8000';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ reducedMotion: 'reduce' });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
await page.route('**/*', (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== new URL(origin).origin) return route.abort();
  if (url.pathname.startsWith('/v1/') || url.pathname === '/health') return route.fulfill({ contentType: 'application/json', body: '{}' });
  return route.continue();
});
const rgb = (value) => {
  const channels = value.match(/[\d.]+/g)?.slice(0, 3).map(Number);
  assert.equal(channels?.length, 3, `Expected RGB color: ${value}`);
  return channels;
};
const luminance = (color) => rgb(color).map((n) => n / 255).map((n) => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
try {
  await page.goto(origin);
  for (const theme of ['light', 'dark']) {
    await page.evaluate((theme) => setTheme(theme), theme);
    const colors = await page.evaluate(() => {
      const root = getComputedStyle(document.documentElement), probe = document.createElement('span');
      document.body.append(probe);
      const entries = ['bg', 'bg-2', 'bg-3', 'fg', 'mid', 'dim', 'acc', 'acc-ink', 'acc-soft', 'ok', 'bad', 'warn', 'blue', 'violet', 'line-2'].map((key) => {
        probe.style.color = root.getPropertyValue(`--${key}`);
        return [key, getComputedStyle(probe).color];
      });
      probe.remove();
      return Object.fromEntries(entries);
    });
    const selectedTheme = await page.locator('.theme-chip[aria-pressed="true"]').evaluate((el) => getComputedStyle(el).color);
    assert.equal(selectedTheme, colors.acc, 'theme chips must not override the application palette');
    for (const selector of ['#csend', '#cstop']) {
      const state = await page.locator(selector).evaluate((el) => ({ fg: getComputedStyle(el).color, bg: getComputedStyle(el).backgroundColor }));
      assert(contrast(state.fg, state.bg) >= 4.5, `${theme}: ${selector} contrast`);
      assert.equal(state.bg, colors[selector === '#csend' ? 'acc' : 'bad']);
    }
    for (const selector of ['#cmodel', '#pref-timeout', '#pref-send']) {
      assert.equal(await page.locator(selector).evaluate((el) => getComputedStyle(el).borderTopColor), colors['line-2']);
    }
    assert.equal(await page.locator('#pref-send').evaluate((el) => getComputedStyle(el).appearance), 'auto');
    assert.equal(await page.locator('#prog').evaluate((el) => getComputedStyle(el).backgroundColor), colors.acc);
    const accent = rgb(colors.acc);
    assert(Math.max(...accent) - Math.min(...accent) > 30, `${theme}: primary accent must not be grayscale`);
    for (const key of ['fg', 'mid', 'dim', 'acc', 'ok', 'bad', 'warn', 'blue', 'violet']) {
      for (const background of ['bg', 'bg-2', 'bg-3']) assert(contrast(colors[key], colors[background]) >= 4.5, `${theme}: ${key}/${background} text contrast`);
    }
    assert(contrast(colors.acc, colors['acc-ink']) >= 4.5, `${theme}: primary button contrast`);
    assert(contrast(colors.acc, colors['acc-soft']) >= 4.5, `${theme}: selected control contrast`);
    assert(contrast(colors['line-2'], colors['bg-2']) >= 3, `${theme}: input boundary contrast`);
    assert.equal(new Set([colors.acc, colors.blue, colors.violet, colors.ok, colors.bad, colors.warn]).size, 6);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const selected = width > 860 ? '#nav [aria-selected="true"]' : '#bnav [aria-selected="true"]';
      assert.notEqual(await page.locator(selected).evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.locator('#cinput').focus();
    assert.equal(await page.locator('.wrapc').evaluate((el) => getComputedStyle(el).outlineColor), colors.acc);
    assert.notEqual(await page.locator('.wrapc').evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
  }
  await page.reload();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  assert.deepEqual(errors, []);
  console.log('color, contrast, selected-state and focus checks passed');
} finally { await browser.close(); }
