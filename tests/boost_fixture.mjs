import { createHash } from 'node:crypto';
import { fixture, BASE } from './improvement_fixture.mjs';
const hash = (s) => createHash('sha256').update(s).digest().subarray(0, 16).toString('base64url');
export async function boostFixture(browser) {
  const f = await fixture(browser), { page } = f;
  const files = new Map([['sample.ts', BASE], ['src/a.ts', 'export function a() { var value = 1; return value; }'], ['src/deep/b.ts', 'export function b() { var value = 2; return value; }'], ['vendor/c.ts', 'export const c = 1;']]);
  const state = { writes: [], calls: [], candidates: [], reports: [], block: null, failPath: '', total: null, httpStatus: 0 };
  const sig = () => hash(JSON.stringify([...files]));
  await page.route('**/v1/tools/execute', async (route) => {
    const { name, arguments: args } = route.request().postDataJSON();
    let result = {};
    if (name === 'fs_list') result = { sig: sig(), total_files: state.total ?? files.size, files: [...files].map(([path, source]) => ({ path, bytes: source.length, mtime: hash(source) })) .slice(0, args.limit || 1000) };
    if (name === 'fs_read') { const content = files.get(args.path); result = { content, sha256: hash(content), binary: false, truncated: false }; }
    if (name === 'fs_write') {
      if (args.expect_sha256 !== hash(files.get(args.path))) return route.fulfill({ json: { results: [{ ok: false, error: 'hash conflict' }] } });
      files.set(args.path, args.content); state.writes.push(args); result = { sha256: hash(args.content) };
    }
    if (name === 'ws_check') {
      if (args.candidate) state.candidates.push(args.candidate);
      const diagnostics = args.candidate?.path === state.failPath ? [{ path: state.failPath, severity: 'error', message: 'candidate rejected', source: 'test' }] : [];
      result = { sig: sig(), files_checked: files.size, errors: diagnostics.length, warnings: 0, semantic: { ms: 1 }, diagnostics, truncated: false, ...(args.candidate ? { candidate: { path: args.candidate.path, sha: hash(args.candidate.content) } } : {}) };
    }
    if (name === 'app_report') { state.reports.push(args); result = { stored: true }; }
    return route.fulfill({ json: { results: [{ ok: true, result }] } });
  });
  await page.route('**/v1/chat/completions', async (route) => {
    const body = route.request().postDataJSON(), data = JSON.parse(body.messages[1].content);
    state.calls.push({ body, data });
    if (state.httpStatus) return route.fulfill({status: state.httpStatus, json: {error: {message: 'rate limited'}}});
    if (state.block) await state.block;
    const match = data.source.match(/var \w+ = \d+/);
    const content = JSON.stringify({ reason: 'Readonly local binding preserves external behavior.', edits: match ? [{ old: match[0], new: match[0].replace('var ', 'const ') }] : [] });
    return route.fulfill({ json: { choices: [{ finish_reason: 'stop', message: { content } }] } });
  });
  return { ...f, files, batch: state };
}
