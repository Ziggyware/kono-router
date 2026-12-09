import assert from 'node:assert/strict';
export async function checkEditorVisual(page, open) {
  const source = 'const enabled = true; const empty = null;\nconst label = "' + 'wide '.repeat(60) + '";\n' + Array.from({ length: 80 }, (_, i) => `let value${i} = ${i}; value${i}++; // line ${i}`).join('\n');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await open('geometry.ts', source);
    await page.waitForSelector('.sem-token[data-symbol]');
    assert.equal(await page.locator('.wi-line-row').count(), source.split('\n').length);
    assert.equal(await page.locator('.wi-line-mirror').getAttribute('aria-hidden'), 'true');
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => setTheme(t), theme);
      const pairs = await page.locator('#wi-hl').evaluate((pre) => {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        const rgb = (color) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        return [...pre.querySelectorAll('.sem-token')].map((el) => {
          const style = getComputedStyle(el), bg = style.backgroundColor;
          return [rgb(style.color), rgb(bg === 'rgba(0, 0, 0, 0)' ? getComputedStyle(pre).backgroundColor : bg)];
        });
      });
      const lum = (rgb) => rgb.map((n) => n / 255).map((n) => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
      for (const [a, b] of pairs) assert((Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05) >= 4.5, `${theme}: rendered token contrast`);
    }
    await page.locator('#wi-ed').evaluate((ed) => { ed.scrollTop = 130; ed.scrollLeft = 80; ed.dispatchEvent(new Event('scroll')); });
    const aligned = await page.evaluate(() => {
      const ed = document.querySelector('#wi-ed'), pre = document.querySelector('#wi-hl');
      const a = getComputedStyle(ed), b = getComputedStyle(pre);
      return ed.scrollTop === pre.scrollTop && ed.scrollLeft === pre.scrollLeft && ['fontFamily', 'fontSize', 'lineHeight', 'padding', 'tabSize', 'letterSpacing'].every((key) => a[key] === b[key]);
    });
    assert(aligned, `${width}: overlay geometry and scroll`);
    assert.equal(await page.locator('.wi-line-mirror').evaluate((el) => getComputedStyle(el).transform), 'matrix(1, 0, 0, 1, 0, -130)');
    await page.evaluate(() => { wsp.wrap = true; wspRenderEditor(true); });
    await page.waitForSelector('.sem-token[data-symbol]');
    assert.equal(await page.locator('#wi-ed').evaluate((ed) => getComputedStyle(ed).whiteSpace), 'pre-wrap');
    const geometry = await page.evaluate(() => {
      const ed = document.querySelector('#wi-ed'), rows = document.querySelectorAll('.wi-line-row'), mirror = document.querySelector('.wi-line-mirror');
      const a = getComputedStyle(ed), b = getComputedStyle(mirror);
      return { first: rows[0].getBoundingClientRect().height, wrapped: rows[1].getBoundingClientRect().height, thirdTop: rows[2].getBoundingClientRect().top, secondBottom: rows[1].getBoundingClientRect().bottom, same: ['fontFamily', 'fontSize', 'lineHeight', 'padding', 'tabSize', 'letterSpacing'].every((key) => a[key] === b[key]) };
    });
    assert(geometry.same && geometry.wrapped > geometry.first && Math.abs(geometry.thirdTop - geometry.secondBottom) < 1, `${width}: wrapped logical line geometry`);
    await page.locator('#wi-ed').fill('first\nsecond\n');
    assert.equal(await page.locator('.wi-line-row').count(), 3);
    assert.equal(await page.locator('.wi-line-row').last().getAttribute('data-line'), '3');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.evaluate(() => { wsp.wrap = false; });
  }
  await page.evaluate(() => { globalThis.Worker = class { constructor() { throw new Error('workers blocked'); } }; });
  await open('fallback.ts', 'const visible = 1;');
  await page.waitForFunction(() => document.querySelector('.sem-status').textContent.includes('workers unavailable'));
  assert.equal(await page.locator('#wi-hl code').textContent(), 'const visible = 1;\n');
  assert.equal(await page.inputValue('#wi-ed'), 'const visible = 1;');
}
