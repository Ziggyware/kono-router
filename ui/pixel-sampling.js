const PIXEL_IDLE_AT = Date.now();
let pixelImageInfo = null, pixelImage = null, pixelLast = null, pixelOwner = '';
const pixelOwnerKey = () => JSON.stringify([apiBase(), sessionId()]);
function pixelPoints(width, height, text = '') {
  const x = width - 1, y = height - 1, mx = Math.floor(x / 2), my = Math.floor(y / 2);
  const points = [['top-left', 0, 0], ['top-right', x, 0], ['bottom-left', 0, y], ['bottom-right', x, y], ['center', mx, my], ['top-center', mx, 0], ['bottom-center', mx, y], ['left-center', 0, my], ['right-center', x, my]];
  for (const [name, fx, fy] of [['quarter-top-left', .25, .25], ['quarter-top-right', .75, .25], ['quarter-bottom-left', .25, .75], ['quarter-bottom-right', .75, .75]]) points.push([name, Math.round(x * fx), Math.round(y * fy)]);
  const custom = text.split(';').map((s) => s.trim()).filter(Boolean);
  if (custom.length > 32 || text.length > 600) throw new Error('Use at most 32 custom x,y pairs');
  for (const [i, point] of custom.entries()) {
    if (!/^\d+,\s*\d+$/.test(point)) throw new Error('Custom pixels use x,y; x,y syntax');
    const [px, py] = point.split(',').map(Number);
    if (!Number.isSafeInteger(px) || !Number.isSafeInteger(py) || px >= width || py >= height) throw new Error('Custom pixel is outside the captured image');
    points.push(['custom-' + (i + 1), px, py]);
  }
  return points;
}
function pixelSample(canvas, source, context, custom = '', note = '') {
  if (!canvas.width || !canvas.height || canvas.width > 8192 || canvas.height > 8192 || canvas.width * canvas.height > 16777216) throw new Error('Capture exceeds the 16-megapixel limit');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Pixel reader unavailable');
  const samples = pixelPoints(canvas.width, canvas.height, custom).map(([name, x, y]) => {
    const rgba = [...ctx.getImageData(x, y, 1, 1).data];
    return { name, x, y, rgba, hex: '#' + rgba.slice(0, 3).map((n) => n.toString(16).padStart(2, '0')).join('') };
  });
  return { status: 'sampled', source, sig: context.sig, page: context.page, at: Date.now(), width: canvas.width, height: canvas.height, samples, note };
}
function pixelContext() {
  if (!wsp.run?.sig || !wsp.run.page) throw new Error('Build/run a preview before attaching pixel diagnostics');
  return { sig: wsp.run.sig, page: wsp.run.page, owner: pixelOwnerKey() };
}
globalThis.pixelReportFor = (run) => pixelLast && pixelOwner === pixelOwnerKey() ? pixelLast : { status: 'unavailable', source: 'display-capture', sig: run.sig, page: run.page, at: PIXEL_IDLE_AT, note: 'No authorized image capture. CSS values are not screen pixels.' };
async function pixelPublish(canvas, source, context, note) {
  if (context.owner !== pixelOwnerKey()) throw new Error('Session/router changed during capture');
  pixelLast = pixelSample(canvas, source, context, $('#pixel-points')?.value || '', note);
  pixelImageInfo = { source, context, note, at: pixelLast.at };
  pixelImage = canvas; pixelOwner = context.owner;
  pixelRender(); wsp.repKey = ''; await wspReport();
}
function pixelRender() {
  const out = $('#pixel-output'); if (!out) return;
  out.textContent = JSON.stringify(pixelLast && pixelOwner === pixelOwnerKey() ? pixelLast : { status: 'unavailable', note: 'Capture or upload an image. Coordinates are zero-based image pixels, not CSS coordinates.' }, null, 2);
}
function pixelPanelHTML(report) {
  return `<details class="pixel-debug"><summary>Pixel diagnostics: ${esc(report?.status || 'unavailable')}</summary><pre>${esc(JSON.stringify(report || { status: 'unavailable' }, null, 2))}</pre><p>Use the Preview pixel panel for permission-based capture or screenshot upload. No CSS-derived guesses.</p></details>`;
}
