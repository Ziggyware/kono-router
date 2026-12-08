import { createHash } from 'node:crypto';
export const BASE = 'export function total() { var a = 1; var b = 2; var c = 3; return a + b + c; }\n';
const hash = (s) => createHash('sha256').update(s).digest().subarray(0, 16).toString('base64url');
export async function fixture(browser) {
  const origin = process.env.KONO_UI_URL || 'http://127.0.0.1:8000';
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const state = { source: BASE, modelCalls: [], writes: [], regression: false, lost: false, conflict: false, proposal: null, errors: [], waitModel: null };
  page.on('pageerror', (e) => state.errors.push(e.message));
  await context.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== new URL(origin).origin) return route.abort();
    const json = (value) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/v1/chat/completions') {
      state.modelCalls.push(request.postDataJSON());
      if (state.waitModel) await state.waitModel;
      const match = state.source.match(/var ([abc]) = [123]/);
      const content = state.proposal ?? JSON.stringify({ reason: 'Use a readonly local binding that is never reassigned; no API or dependency changes.', edits: match ? [{ old: match[0], new: match[0].replace('var ', 'const ') }] : [] });
      return json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    }
    if (url.pathname === '/v1/tools/execute') {
      const body = request.postDataJSON(), name = body.name, args = body.arguments;
      let result = {};
      if (name === 'fs_read') result = { content: state.source, sha256: hash(state.source), binary: false, truncated: false };
      if (name === 'fs_list') result = { total_files: 1, sig: hash(state.source), files: [{ path: 'sample.ts', bytes: state.source.length, mtime: state.source, mime: 'text/typescript' }] };
      if (name === 'ws_check') {
        const diagnostics = state.regression && state.source !== BASE ? [{ severity: 'error', path: 'sample.ts', source: 'test', message: 'Regressed project' }] : [];
        result = { sig: hash(state.source), errors: diagnostics.length, warnings: 0, files_checked: 1, truncated: false, ...(args.candidate ? { candidate: { path: args.candidate.path, sha: hash(args.candidate.content) } } : {}), semantic: { ms: 1, ...(state.skipped ? { skipped: "unavailable" } : {}) }, diagnostics };
      }
      if (name === 'fs_write') {
        if (state.conflict) { state.source += '// external change\n'; state.conflict = false; }
        if (args.expect_sha256 !== hash(state.source)) return json({ results: [{ ok: false, error: 'changed since you read it' }] });
        state.source = args.content; state.writes.push(args);
        if (state.lost) { state.lost = false; return route.abort(); }
        result = { sha256: hash(state.source), bytes: state.source.length };
      }
      return json({ results: [{ ok: true, result }] });
    }
    if (url.pathname.startsWith('/v1/') || url.pathname === '/health') return json({});
    return route.continue();
  });
  await page.goto(origin);
  async function open() {
    await page.evaluate(({ source, sha }) => {
      wsp.open = true; wsp.live = false; wsp.tab = 'edit'; wsp.mtab = 'code'; wsp.editing = 'sample.ts'; wsp.dirty = false; wsp.stale = null; wsp.buffer = null;
      wsp.cache.set('sample.ts', { content: source, sha, sig: '' });
      document.querySelector('#v-chat').classList.add('wsp-on'); document.querySelector('#wsp').hidden = false;
      wspLayout(); wspRenderEditor(true);
    }, { source: state.source, sha: hash(state.source) });
    await page.waitForFunction(() => improvementView.record !== null);
  }
  await open();
  return { page, context, state, open, run: (action = 'improve', index = null) => page.evaluate(({ action, index }) => improvementRun(action, index), { action, index }), record: () => page.evaluate(() => improvementLoad(improvementKey(wsp.editing))) };
}
