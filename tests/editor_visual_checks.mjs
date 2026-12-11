import assert from 'node:assert/strict';
export async function checkEditorVisual(page, open) {
  const source = 'const enabled = true; const empty = null;\nconst label = "' + 'wide '.repeat(60) + '";\n' + Array.from({ length: 80 }, (_, i) => `let value${i} = ${i}; value${i}++; // line ${i}`).join('\n');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await open('geometry.ts', source);
    await page.waitForFunction(() => document.querySelector('#wi-hl code')?.textContent?.includes('let value0'));
    assert.equal(await page.locator('.wi-line-row').count(), source.split('\n').length);
    assert.equal(await page.locator('.wi-line-mirror').getAttribute('aria-hidden'), 'true');
    const gutter = await page.locator('.wi-line-row').first().evaluate((row) => {
      const number = getComputedStyle(row, '::before'), rect = row.getBoundingClientRect();
      const wrap = row.closest('.wi-hl-wrap').getBoundingClientRect();
      const right = rect.right - parseFloat(number.right), left = right - parseFloat(number.width);
      return { content: number.content, color: number.color, background: getComputedStyle(row.closest('.wi-hl-wrap').querySelector('.wi-gutter-bg')).backgroundColor, left, right, gutterLeft: wrap.left, textLeft: row.closest('.wi-hl-wrap').querySelector('.wi-ed').getBoundingClientRect().left };
    });
    assert.equal(gutter.content, '"1"');
    assert(gutter.left >= gutter.gutterLeft - 1 && gutter.right <= gutter.textLeft + 1 && gutter.right > gutter.left, `${width}: first line number is inside the visible gutter: ${JSON.stringify(gutter)}`);
    assert.notEqual(gutter.color, gutter.background, `${width}: line number contrasts with gutter`);
    // Desktop honours --editor-font-size; the mobile stylesheet pins the
    // editor at 13px !important (ui/workspace.css), so there we assert the
    // gutter matches the pinned size instead of growing to 28px.
    if (width > 600) {
      await page.evaluate(() => document.documentElement.style.setProperty('--editor-font-size', '28px'));
      try {
        await page.waitForFunction(() => parseFloat(document.querySelector('.wi-hl-wrap').style.getPropertyValue('--wi-gutter-width')) >= 40);
      } catch (e) {
        const state = await page.evaluate(() => ({
          gutter: document.querySelector('.wi-hl-wrap')?.style.getPropertyValue('--wi-gutter-width'),
          fontSize: getComputedStyle(document.querySelector('#wi-ed')).fontSize,
          rows: document.querySelectorAll('.wi-line-row').length,
          hidden: document.querySelector('#wi-ed')?.offsetParent === null,
        })).catch(() => ({}));
        throw new Error(`${width}: gutter did not grow at 28px font: ${JSON.stringify(state)} (${e.message})`);
      }
    } else {
      await page.waitForFunction(() => getComputedStyle(document.querySelector('#wi-ed')).fontSize === '13px');
    }
    const largeFontGutter = await page.locator('.wi-line-row').first().evaluate((row) => {
      const wrap = row.closest('.wi-hl-wrap'), n = getComputedStyle(row, '::before'), r = row.getBoundingClientRect();
      return { left: r.right - parseFloat(n.right) - parseFloat(n.width), right: r.right - parseFloat(n.right), gutterLeft: wrap.getBoundingClientRect().left, textLeft: wrap.querySelector('.wi-ed').getBoundingClientRect().left };
    });
    assert(largeFontGutter.left >= largeFontGutter.gutterLeft - 1 && largeFontGutter.right <= largeFontGutter.textLeft + 1, `${width}: font changes keep the gutter aligned`);
    await page.evaluate(() => document.documentElement.style.setProperty('--editor-font-size', '12px'));
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => setTheme(t), theme);
      const pairs = await page.locator('#wi-hl').evaluate((pre) => {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        const rgb = (color) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        return [...pre.querySelectorAll('.wi-hl .hl-kw, .wi-hl .hl-str, .wi-hl .hl-num, .wi-hl .hl-comm, .wi-hl .hl-lit')].map((el) => {
          const style = getComputedStyle(el), bg = style.backgroundColor;
          return [rgb(style.color), rgb(bg === 'rgba(0, 0, 0, 0)' ? getComputedStyle(pre).backgroundColor : bg)];
        });
      });
      assert(pairs.length > 0, `${theme}: fallback tokens present for contrast checks`);
      const lum = (rgb) => rgb.map((n) => n / 255).map((n) => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
      for (const [a, b] of pairs) assert((Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05) >= 4.5, `${theme}: rendered token contrast`);
    }
    await page.locator('#wi-ed').evaluate((ed) => { ed.scrollTop = 130; ed.scrollLeft = 80; ed.dispatchEvent(new Event('scroll')); });
    const aligned = await page.evaluate(() => {
      const ed = document.querySelector('#wi-ed'), pre = document.querySelector('#wi-hl');
      const a = getComputedStyle(ed), b = getComputedStyle(pre);
      return ed.scrollTop === pre.scrollTop && ed.scrollLeft === pre.scrollLeft && ['fontFamily', 'fontSize', 'lineHeight', 'padding', 'tabSize', 'letterSpacing', 'wordSpacing', 'fontVariantLigatures', 'fontKerning', 'textRendering'].every((key) => a[key] === b[key]);
    });
    assert(aligned, `${width}: overlay geometry and scroll`);
    assert.equal(await page.locator('.wi-line-mirror').evaluate((el) => getComputedStyle(el).transform), 'matrix(1, 0, 0, 1, 0, -130)');
    await page.evaluate(() => { wsp.wrap = true; wspRenderEditor(true); });
    await page.waitForFunction(() => document.querySelector('#wi-hl code')?.textContent?.includes('const label'));
    assert.equal(await page.locator('#wi-ed').evaluate((ed) => getComputedStyle(ed).whiteSpace), 'pre-wrap');
    const geometry = await page.evaluate(() => {
      const ed = document.querySelector('#wi-ed'), rows = document.querySelectorAll('.wi-line-row'), mirror = document.querySelector('.wi-line-mirror');
      const a = getComputedStyle(ed), b = getComputedStyle(mirror);
      return { first: rows[0].getBoundingClientRect().height, wrapped: rows[1].getBoundingClientRect().height, thirdTop: rows[2].getBoundingClientRect().top, secondBottom: rows[1].getBoundingClientRect().bottom, same: ['fontFamily', 'fontSize', 'lineHeight', 'padding', 'tabSize', 'letterSpacing', 'wordSpacing', 'fontVariantLigatures', 'fontKerning', 'textRendering'].every((key) => a[key] === b[key]) };
    });
    assert(geometry.same && geometry.wrapped > geometry.first && Math.abs(geometry.thirdTop - geometry.secondBottom) < 1, `${width}: wrapped logical line geometry`);
    await page.locator('#wi-ed').fill('first\nsecond\n');
    assert.equal(await page.locator('.wi-line-row').count(), 3);
    assert.equal(await page.locator('.wi-line-row').last().getAttribute('data-line'), '3');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.evaluate(() => { wsp.wrap = false; });
  }
  // Exercise real multi-digit glyph widths, not just the pseudo-element box.
  // The widest selected font and large type must fit within the clipped gutter.
  const manyLines = Array.from({ length: 1100 }, (_, i) => `let item${i} = ${i};`).join('\n');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await open('numbers.ts', manyLines);
    for (const family of ['monospace', 'Georgia', 'Arial']) for (const size of [12, 28]) {
      await page.evaluate(({family, size}) => {
        document.documentElement.style.setProperty('--editor-font-family', family);
        document.documentElement.style.setProperty('--editor-font-size', `${size}px`);
      }, {family, size});
      await page.waitForFunction(({size, family}) => {
        const ed = document.querySelector('#wi-ed');
        // Mobile pins size AND family via font shorthand !important
        // (ui/workspace.css), so neither is asserted there; the metric
        // checks below use the actual computed typography.
        if (innerWidth <= 600) return true;
        return parseFloat(getComputedStyle(ed).fontSize) === size && getComputedStyle(ed).fontFamily.includes(family);
      }, {size, family});
      await page.locator('#wi-ed').evaluate((ed) => {
        ed.scrollTop = 995 * parseFloat(getComputedStyle(ed).lineHeight);
        ed.dispatchEvent(new Event('scroll'));
      });
      const metric = await page.locator('.wi-line-row[data-line="1000"]').evaluate((row) => {
        const wrap = row.closest('.wi-hl-wrap'), ed = wrap.querySelector('.wi-ed'), hl = wrap.querySelector('.wi-hl');
        const mirror = wrap.querySelector('.wi-line-mirror'), box = row.getBoundingClientRect(), area = wrap.getBoundingClientRect();
        const n = getComputedStyle(row, '::before'), style = getComputedStyle(row), canvas = document.createElement('canvas').getContext('2d');
        canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const right = box.right - parseFloat(n.right), left = right - parseFloat(n.width);
        const textWidth = canvas.measureText('1000').width;
        return { left, right, areaLeft:area.left, editorLeft:ed.getBoundingClientRect().left, top:box.top, bottom:box.bottom, areaTop:area.top, areaBottom:area.bottom, textWidth, available:parseFloat(n.width) - parseFloat(n.paddingRight), mirrorBorder:getComputedStyle(mirror).borderLeftWidth, hlBorder:getComputedStyle(hl).borderLeftWidth, editorBorder:getComputedStyle(ed).borderLeftWidth };
      });
      assert(metric.top >= metric.areaTop && metric.bottom <= metric.areaBottom, `${width}/${family}/${size}: line 1000 visible`);
      assert(metric.left >= metric.areaLeft - .5 && metric.right <= metric.editorLeft + .5, `${width}/${family}/${size}: number box inside gutter: ${JSON.stringify(metric)}`);
      assert(metric.available >= metric.textWidth + 4, `${width}/${family}/${size}: complete number has breathing room: ${JSON.stringify(metric)}`);
      assert.equal(metric.mirrorBorder, metric.editorBorder, 'mirror has no inherited pre border');
      assert.equal(metric.hlBorder, metric.editorBorder, 'highlight has no inherited pre border');
    }
  }
  await page.evaluate(() => { document.documentElement.style.removeProperty('--editor-font-family'); document.documentElement.style.removeProperty('--editor-font-size'); });
  await open('fallback.ts', 'const visible = 1;');
  await page.waitForFunction(() => document.querySelector('#wi-hl code')?.textContent?.includes('const visible'));
  assert.equal(await page.locator('#wi-hl code').textContent(), 'const visible = 1; ');
  assert.equal(await page.inputValue('#wi-ed'), 'const visible = 1;');
}
