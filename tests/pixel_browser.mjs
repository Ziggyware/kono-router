import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { boostFixture } from './boost_fixture.mjs';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
try {
  const f = await boostFixture(browser), { page, batch } = f;
  const png = await page.evaluate(() => {
    wsp.run = { sig: 'pixel-test', page: 'index.html', entry: 'index.html', errors: new Map(), warnings: new Map(), logs: 0, console: [], t0: performance.now() };
    wsp.tab = 'preview'; wsp.mtab = 'preview'; wspPanes();
    const c = document.createElement('canvas'); c.width = 8; c.height = 8;
    const ctx = c.getContext('2d'); ctx.fillStyle = '#112233'; ctx.fillRect(0, 0, 8, 8);
    for (const [x, y, color] of [[0, 0, '#ff0000'], [7, 0, '#00ff00'], [0, 7, '#0000ff'], [7, 7, '#ffffff'], [3, 3, '#123456']]) { ctx.fillStyle = color; ctx.fillRect(x, y, 1, 1); }
    return c.toDataURL('image/png').split(',')[1];
  });
  await page.locator('.pixel-panel summary').click();
  await page.locator('#pixel-upload').setInputFiles({ name: 'preview.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.waitForFunction(() => pixelLast?.status === 'sampled' && !pixelBusy);
  const report = await page.evaluate(() => pixelLast);
  const color = (name) => report.samples.find((p) => p.name === name).hex;
  assert.equal(report.width, 8); assert.equal(report.height, 8);
  assert.equal(report.samples.length, 13);
  assert.equal(color('top-left'), '#ff0000'); assert.equal(color('top-right'), '#00ff00');
  assert.equal(color('bottom-left'), '#0000ff'); assert.equal(color('bottom-right'), '#ffffff'); assert.equal(color('center'), '#123456');
  assert.match(report.note, /not verified/);
  await page.fill('#pixel-points', '1,2; 6,5');
  await page.click('[data-pixel="resample"]');
  await page.waitForFunction(() => pixelLast?.samples?.length === 15 && !pixelBusy);
  assert.equal(await page.evaluate(() => pixelLast.at), report.at, 'resampling cannot refresh capture time');
  assert.equal(await page.evaluate(() => pixelLast.samples[13].hex), '#112233');
  await page.fill('#pixel-points', '8,0'); await page.click('[data-pixel="resample"]');
  await page.waitForFunction(() => pixelLast?.status === 'unavailable' && !pixelBusy);
  assert.match(await page.locator('#pixel-output').textContent(), /outside/);
  assert(batch.reports.some((r) => r.pixels?.samples?.some((s) => s.hex === '#123456')), 'app_report carries real sampled image colors');
  await page.click('[data-pixel="clear"]');
  await page.waitForFunction(() => pixelLast === null && !pixelBusy);
  assert.equal(await page.evaluate(() => pixelReportFor(wsp.run).status), 'unavailable');
  assert.deepEqual(f.state.errors, []);
  await f.context.close();
  console.log('real PNG pixel colors, custom coordinates, unchanged provenance time, app_report and unavailable states passed');
} finally { await browser.close(); }
