import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { fixture, BASE } from './improvement_fixture.mjs';
import { safetyChecks } from './improvement_safety.mjs';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
try {
  const f = await fixture(browser), { page, state } = f;
  assert.equal(await page.isChecked('#pref-improve'), false);
  await f.run(); assert.equal(state.modelCalls.length, 0, 'off means no model requests');
  // Exercise the legacy history mutation path directly; it is no longer scheduled.
  await page.evaluate(() => { preferences.improve = true; improvementTick(); });
  assert.equal(state.modelCalls.length, 0, 'legacy preference does not schedule runs');
  await f.run();
  await page.waitForFunction(() => improvementView.record?.versions.length === 2 && !improvement.job);
  assert.notEqual(state.source, BASE); assert.equal(state.writes.length, 1);
  assert.equal(await page.inputValue('#wi-ed'), state.source);
  const body = state.modelCalls[0];
  assert.equal(body.kono_tools, false); assert.equal(body.tool_choice, 'none'); assert.deepEqual(body.tools, []);
  assert.equal(body.max_tokens, 3000);
  await page.waitForTimeout(200); await f.run(); await f.run();
  assert.equal(state.modelCalls.length, 3); assert.equal((await f.record()).used, 3);
  await f.run(); assert.equal(state.modelCalls.length, 3, 'budget blocks further requests');
  await page.reload(); await f.open(); await f.run();
  assert.equal(state.modelCalls.length, 3, 'budget survives reload');
  await page.locator('.improvement-panel summary').click();
  await page.click('[data-improvement="previous"]');
  await page.waitForFunction(() => improvementView.record?.cursor === 2 && !improvement.job);
  assert.equal((await f.record()).paused, true);
  assert.equal(state.source, (await f.record()).versions[2].source);
  await f.run('history', 3); assert.equal(state.source, (await f.record()).versions[3].source);
  await page.locator('#wi-ed').fill(state.source + '// unsaved\n');
  const calls = state.modelCalls.length, writes = state.writes.length;
  await f.run(); assert.equal(state.modelCalls.length, calls); assert.equal(state.writes.length, writes);
  assert.match(await page.inputValue('#wi-ed'), /unsaved/);
  assert.deepEqual(state.errors, []);
  await f.context.close();
  await safetyChecks(browser);
  console.log('on-demand improvement history, validation and recovery browser checks passed');
} finally { await browser.close(); }
