import assert from 'node:assert/strict';
import { fixture, BASE } from './improvement_fixture.mjs';
const enable = (page) => page.evaluate(() => { preferences.improve = true; applyPreferences(); });
export async function safetyChecks(browser) {
  for (const scenario of ['rollback', 'lost', 'conflict', 'bad-model', 'bad-types', 'no-change', 'storage', 'session', 'locks', 'manual', 'stop', 'skipped', 'worker']) {
    const f = await fixture(browser), { page, state } = f;
    await enable(page);
    if (scenario === 'rollback') state.regression = true;
    if (scenario === 'lost') state.lost = true;
    if (scenario === 'conflict') state.conflict = true;
    if (scenario === 'bad-model') state.proposal = '```not JSON```';
    if (scenario === 'bad-types') state.proposal = JSON.stringify({ reason: 'bad type', edits: [{ old: 'var a = 1', new: 'const a: number = "bad"' }] });
    if (scenario === 'no-change') state.proposal = JSON.stringify({ reason: 'No defensible improvement.', edits: [] });
    if (scenario === 'storage') await page.evaluate(() => { improvementStore = async () => { throw new Error('storage unavailable'); }; });
    if (scenario === 'skipped') state.skipped = true;
    if (scenario === 'worker') await page.evaluate(() => { globalThis.Worker = class { constructor() { throw new Error('blocked'); } }; });
    let pending;
    if (['session', 'locks', 'manual', 'stop'].includes(scenario)) {
      let release; state.waitModel = new Promise((resolve) => { release = resolve; });
      pending = f.run();
      while (!state.modelCalls.length) await new Promise((resolve) => setTimeout(resolve, 10));
      if (scenario === 'session') await page.evaluate(() => store.set('chat_session', 'another-session'));
      else if (scenario === 'manual') await page.locator('#wi-ed').fill(BASE + '// user draft');
      else if (scenario === 'stop') await page.evaluate(() => { preferences.improve = false; applyPreferences(); });
      else {
        const other = await f.context.newPage(); await other.goto(page.url());
        const available = await other.evaluate(() => navigator.locks.request('kono-improvement:' + improvementKey('sample.ts'), { ifAvailable: true }, (lock) => Boolean(lock)));
        assert.equal(available, false, 'another tab cannot acquire the active file lock'); await other.close();
      }
      release(); await pending;
    } else await f.run();
    if (scenario === 'rollback') { assert.equal(state.source, BASE); assert.equal(state.writes.length, 2); assert.equal((await f.record()).pending, null); state.regression = false; await f.run('resume'); assert.equal(await page.evaluate(() => improvement.blocked), false); await f.run(); assert.notEqual(state.source, BASE); }
    else if (scenario === 'lost') {
      assert.notEqual(state.source, BASE); assert((await f.record()).pending, 'lost response retains recovery journal');
      await page.reload(); await f.open(); await f.run('recover');
      assert.equal(state.source, BASE); assert.equal((await f.record()).pending, null);
    } else if (scenario === 'conflict') {
      assert.match(state.source, /external change/); assert.equal(state.writes.length, 0);
      await f.run('recover'); assert.match(state.source, /external change/);
    } else if (scenario === 'locks') assert.equal(state.writes.length, 1);
    else { assert.equal(state.source, BASE, scenario); assert.equal(state.writes.length, 0, scenario); }
    if (scenario === 'manual') assert.match(await page.inputValue('#wi-ed'), /user draft/);
    assert.deepEqual(state.errors, [], scenario);
    await f.context.close();
  }
  const f = await fixture(browser);
  await enable(f.page);
  await f.page.evaluate(() => { wsp.open = false; improvement.lastInput = 0; improvement.next = 0; improvementTick(); });
  assert.equal(f.state.modelCalls.length, 0, 'closed workspace does not run');
  await f.page.evaluate(() => { wsp.open = true; Object.defineProperty(document, 'hidden', { configurable: true, value: true }); improvementTick(); });
  assert.equal(f.state.modelCalls.length, 0, 'hidden tab does not run');
  const rec = await f.record();
  const conflict = await f.page.evaluate(async (record) => {
    const key = improvementKey('sample.ts'); await improvementStore(key, record);
    try { await improvementStore(key, record); return false; } catch { return true; }
  }, rec);
  assert.equal(conflict, true, 'history revision checks refuse stale writes');
  await f.context.close();
}
