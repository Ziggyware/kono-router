// Browser regression test. Start the app on port 8000, install playwright-core
// without saving it, and set CHROMIUM_PATH to a local Chromium binary:
//   CHROMIUM_PATH=/path/to/chromium node tests/chat_ui_browser.mjs
// Optional KONO_MD_FIXTURES points to unpacked marked/dompurify/highlight
// packages; without it this exercises the offline markdown renderer.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const url = process.env.KONO_UI_URL || 'http://127.0.0.1:8000/';
const fixtures = process.env.KONO_MD_FIXTURES;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'], headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [], requests = [], resumeRequests = [], sessions = new Map();
page.on('pageerror', (e) => errors.push(e.message));
await page.addInitScript(() => {
  window.__copies = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => window.__copies.push(text) } });
});
await page.route('**/*', async (route) => {
  const request = route.request(), u = new URL(request.url());
  if (u.hostname === 'cdn.jsdelivr.net' && fixtures) {
    const match = u.pathname.match(/^\/npm\/(marked@[^/]+|dompurify@[^/]+|@highlightjs\/cdn-assets@[^/]+)\/(.*)$/);
    if (match) {
      const dir = match[1].startsWith('marked') ? 'marked' : match[1].startsWith('dompurify') ? 'dompurify' : 'highlight';
      try { return route.fulfill({ status: 200, contentType: 'application/javascript', body: await readFile(path.join(fixtures, dir, match[2])) }); }
      catch { return route.abort(); }
    }
  }
  if (u.origin !== new URL(url).origin) return route.abort();
  if (!u.pathname.startsWith('/v1/') && u.pathname !== '/health') return route.continue();
  const session = request.headers()['x-kono-session'] || 'none';
  let result = {};
  if (u.pathname === '/v1/tools/execute') {
    const body = request.postDataJSON(), calls = body.calls || [{ name: body.name, arguments: body.arguments }];
    const files = sessions.get(session) || new Map(); sessions.set(session, files);
    result = { results: calls.map((call) => {
      if (call.name === 'fs_write') { files.set(call.arguments.path, call.arguments.content); return { ok: true, result: {} }; }
      if (call.name === 'fs_list') return { ok: true, result: { files: [...files].map(([name, value]) => ({ path: name, bytes: value.length })), sig: 'test' } };
      return { ok: true, result: {} };
    }) };
  } else if (u.pathname === '/v1/chat/completions') {
    requests.push(request.postDataJSON());
    const last = requests.at(-1).messages?.at(-1)?.content;
    if (last === 'slow request') await new Promise((resolve) => setTimeout(resolve, 800));
    if (last === 'abort me') return route.abort();
    if (last === 'resume me') {
      // Gateway cutoff after committed text: checkpoint frame, partial
      // content, then the resume frame asking the client to resume run-7.
      const sse = [
        'data: {"id":"chatcmpl-run-7","object":"chat.completion.chunk","created":1,"model":"free:auto","provider":"kono-router","kono":{"type":"checkpoint","runId":"run-7","seq":2,"streamed_text_byte_offset":11},"choices":[]}',
        'data: {"id":"chatcmpl-run-7","object":"chat.completion.chunk","created":1,"model":"free:auto","provider":"kono-router","choices":[{"index":0,"delta":{"content":"first half "},"finish_reason":null}]}',
        'data: {"id":"chatcmpl-run-7","object":"chat.completion.chunk","created":1,"model":"free:auto","provider":"kono-router","kono":{"type":"resume","runId":"run-7","seq":3,"streamed_text_byte_offset":11,"status":"checkpointed"},"choices":[]}',
        'data: [DONE]',
      ].join('\n\n') + '\n\n';
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse });
    }
    result = { choices: [{ message: { content: 'A complete answer.' }, finish_reason: 'stop' }] };
  } else if (u.pathname.startsWith('/v1/chat/runs/') && u.pathname.endsWith('/resume') && request.method() === 'POST') {
    resumeRequests.push({ path: u.pathname, body: request.postDataJSON() });
    const sse = [
      'data: {"id":"chatcmpl-run-7","object":"chat.completion.chunk","created":1,"model":"free:auto","provider":"kono-router","kono":{"type":"resume","runId":"run-7","seq":3,"streamed_text_byte_offset":11,"status":"checkpointed"},"choices":[]}',
      'data: {"id":"chatcmpl-run-7","object":"chat.completion.chunk","created":1,"model":"free:auto","provider":"kono-router","choices":[{"index":0,"delta":{"content":"second half."},"finish_reason":null}]}',
      'data: {"id":"chatcmpl-run-7","object":"chat.completion.chunk","created":1,"model":"free:auto","provider":"kono-router","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ].join('\n\n') + '\n\n';
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse });
  } else if (u.pathname === '/v1/conversations/current' && request.method() === 'GET') {
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  } else if (u.pathname === '/v1/models') result = { data: [] };
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
});
try {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cnew');
  if (fixtures) await page.waitForFunction(() => MD !== null);
  await page.evaluate(() => {
    const code = '<img src=x onerror=alert(1)>\n' + Array.from({ length: 140 }, (_, i) => `const item${i} = "<img src=x onerror=alert(1)> & value"; // line ${i}`).join('\n') + '\n';
    window.__code = code;
    window.__message = 'An answer with code.\n\n```js\n' + code + '```\n\nDone.';
    conv.messages = [{ role: 'user', content: 'A question' }, { role: 'assistant', content: window.__message, reasoning_content: 'private reasoning', tool_calls: [{ id: 'one', function: { name: 'private_tool', arguments: 'private args' } }] }];
    renderThread();
  });
  assert.equal(await page.locator('.code-block').count(), 1);
  assert.equal(await page.evaluate(() => document.querySelector('.code-block')._sbxRaw === window.__code), true);
  assert.equal(await page.locator('.code-block img').count(), 0, 'code must not become executable HTML');
  await page.locator('.code-copy-bottom').click();
  assert.equal(await page.evaluate(() => window.__copies.at(-1) === window.__code), true, 'bottom code copy');
  await page.locator('.msg.a [data-act=copy]').click();
  assert.equal(await page.evaluate(() => window.__copies.at(-1) === window.__message), true, 'message copy excludes reasoning and tool data');
  await page.locator('.msg.u [data-act=copy]').click();
  assert.equal(await page.evaluate(() => window.__copies.at(-1)), 'A question');
  await page.evaluate(() => { const t = document.querySelector('#thread'), b = document.querySelector('.code-block'); t.scrollTop = b.offsetTop + 500; });
  const geometry = await page.evaluate(() => {
    const thread = document.querySelector('#thread').getBoundingClientRect(), block = document.querySelector('.code-block').getBoundingClientRect(), icon = document.querySelector('.code-copy-icon').getBoundingClientRect();
    return { threadTop: thread.top, threadBottom: thread.bottom, blockTop: block.top, blockBottom: block.bottom, iconTop: icon.top, iconBottom: icon.bottom };
  });
  assert(geometry.blockTop < geometry.threadTop && geometry.blockBottom > geometry.threadBottom, 'long code must straddle viewport');
  assert(geometry.iconTop >= geometry.threadTop && geometry.iconBottom <= geometry.threadBottom, 'copy icon remains in viewport');
  await page.locator('.code-copy-icon').click();
  assert.equal(await page.evaluate(() => window.__copies.at(-1) === window.__code), true, 'sticky code copy');
  await page.click('#cside');
  assert((await page.locator('#side').boundingBox()).width >= 800, 'settings expands on wide screens');
  await page.fill('#ptop-p', '0.8');
  await page.fill('#ptool-rounds', '3');
  await page.fill('#pcontinue-rounds', '4');
  await page.uncheck('#pstream');
  await page.check('#pcode-wrap');
  await page.locator('#side [data-close]').click();
  await page.evaluate(async () => wsExec('fs_write', { path: 'old.txt', content: 'old workspace' }));
  const old = await page.evaluate(() => sessionId());
  await page.click('#cnew');
  const next = await page.evaluate(() => sessionId());
  assert.notEqual(next, old, 'new chat rotates workspace namespace');
  assert.equal(sessions.get(old)?.get('old.txt'), 'old workspace', 'previous workspace remains recoverable');
  assert.equal(sessions.get(next)?.size || 0, 0, 'new workspace starts empty');
  await page.fill('#cinput', 'hello');
  await page.click('#csend');
  await page.waitForFunction(() => document.querySelector('.msg.a .md')?.textContent.includes('A complete answer.'));
  assert.equal(await page.evaluate(() => persistedConv().messages.filter((m) => Number.isSafeInteger(m._m?.created)).length), 2, "new message times persist without exposing live metadata");
  const payload = requests.at(-1);
  assert.equal(payload.top_p, 0.8);
  assert.equal(payload.kono_rounds, 3);
  assert.equal(payload.kono_continue_rounds, 4);
  assert.equal(payload.kono_continue, true);
  await page.fill('#cinput', 'slow request');
  await page.click('#csend');
  await page.click('#cnew');
  await page.waitForTimeout(1000);
  assert.equal(await page.locator('#thread article').count(), 0, 'aborted previous answer must not enter a new chat');
  await page.reload({ waitUntil: 'domcontentloaded' });
  assert.equal(await page.locator('#ptop-p').inputValue(), '0.8');
  assert.equal(await page.locator('#pcode-wrap').isChecked(), true);
  // Packet D: structured error block renders from stored metadata, with a
  // Retry attached to the block (not just the foot).
  await page.evaluate(() => {
    conv.messages = [
      { role: 'user', content: 'poisoned?' },
      { role: 'assistant', content: '', _m: { total: 124213, partial: false, degraded: true, provider: 'openrouter', tuple: 'openrouter/free:auto', attempts: 3, endpoints: 5, failureKind: 'upstream', error: 'Every upstream endpoint failed (3 attempts) — no answer was inserted into chat.', errorInfo: { code: 'POISON_SOFTBLOCK', kind: 'upstream', provider: 'openrouter', tuple: 'openrouter/free:auto', tier: 1, attempts: 3, endpoints: 5, message: '' } } },
    ];
    renderThread();
  });
  const block = page.locator('.msg.a').last().locator('.error-block');
  assert.equal(await block.count(), 1, 'hard-fail error block renders');
  const blockText = await block.textContent();
  assert.match(blockText, /openrouter · openrouter\/free:auto/, 'block names the provider and tuple');
  assert.match(blockText, /tier 1 · 3 attempts · across 5 endpoints/, 'block shows tier and attempts');
  assert.match(blockText, /POISON_SOFTBLOCK/, 'block shows the machine code');
  assert.match(blockText, /Nothing was added to chat history/, 'block states what was saved');
  assert.equal(await block.locator('[data-act=retry]').count(), 1, 'Retry is attached to the block');
  // A user stop is not a failure: no error block, foot says "stopped".
  // Streaming lives in the settings panel, so open it to re-enable it.
  await page.click('#cside');
  await page.check('#pstream');
  await page.locator('#side [data-close]').click();
  await page.fill('#cinput', 'slow request');
  await page.click('#csend');
  // Force: the live activity line repaints every second, so Playwright's
  // stability wait can outlast the mocked 800ms stall; the button is
  // visible and the click must land while the turn is in flight.
  await page.click('#cstop', { force: true });
  await page.waitForFunction(() => [...document.querySelectorAll('.msg.a .foot')].at(-1)?.textContent.includes('stopped'));
  assert.equal(await page.locator('.msg.a').last().locator('.error-block').count(), 0, 'user stop renders no error block');
  // A transport abort is not a user stop: the error names the connection loss.
  await page.fill('#cinput', 'abort me');
  await page.click('#csend');
  await page.waitForFunction(() => [...document.querySelectorAll('.msg.a .foot .err')].at(-1)?.textContent.length > 0);
  const abortErr = await page.locator('.msg.a .foot .err').last().textContent();
  assert.doesNotMatch(abortErr, /^stopped$/, 'transport abort is never labelled stopped');
  assert.match(abortErr, /Cannot reach|connection|lost/i, 'transport abort names the connection failure');
  assert.equal(await page.locator('.msg.a').last().locator('.error-block').count(), 1, 'transport abort renders an error block');
  // A gateway cutoff resumes under the same run id instead of replaying.
  await page.fill('#cinput', 'resume me');
  await page.click('#csend');
  await page.waitForFunction(() => [...document.querySelectorAll('.msg.a .md')].at(-1)?.textContent.includes('second half.'));
  assert.equal(resumeRequests.length, 1, 'one resume POST is made for the cutoff run');
  assert.equal(resumeRequests[0].path, '/v1/chat/runs/run-7/resume', 'resume POST names the run from the frame');
  assert.match(await page.locator('.msg.a .md').last().textContent(), /first half second half\./, 'resumed content continues the same message');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'mobile viewport must not overflow');
  await page.click('#cside');
  assert((await page.locator('#side').boundingBox()).width <= 390, 'settings fits mobile screen');
  assert.deepEqual(errors, []);
  console.log(`chat browser checks passed (${fixtures ? 'markdown libraries' : 'offline fallback'})`);
} finally { await browser.close(); }
