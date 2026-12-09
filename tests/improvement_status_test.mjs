import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const loop = await readFile('ui/improvement-loop.js', 'utf8');
const view = await readFile('ui/improvement-view.js', 'utf8');
function setup() {
  const badge = {textContent:''}, status = {textContent:''}, diff = {textContent:''};
  const ctx = vm.createContext({
    preferences: { improve: true, improveInterval: 30 },
    improvement: { job:null, blocked:false, note:'', next:0, lastInput:0 },
    boostSession:null, document:{hidden:false, addEventListener(){}},
    wsp:{open:true, dirty:false, stale:null, building:false, holdFix:false, editing:'main.js'},
    current:'chat', chatCtl:null, setInterval(){}, Date, console,
    $: (s) => ({'#improvement-state':badge, '#improvement-diff':diff}[s] || null),
    $$: (s) => s === '.improvement-status' ? [status] : [],
    improvementKey: (p) => p, improvementLoad: async () => ({versions:[], cursor:-1, used:0, paused:false, pending:null, note:''}),
    boostStart: () => { ctx.starts++; }, starts:0,
  });
  vm.runInContext(loop,ctx); vm.runInContext(view,ctx);
  return {ctx,badge,status,diff,run:(s)=>vm.runInContext(s,ctx)};
}
test('scheduler and displayed status reflect real idle gates without starting early', () => {
  const t=setup();
  t.run('improvementView.record={versions:[],cursor:-1,used:0,paused:false,pending:null,note:""}; wsp.dirty=true; improvementTick()');
  assert.match(t.status.textContent,/Save or discard unsaved edits/); assert.equal(t.ctx.starts,0);
  t.run('wsp.dirty=false; wsp.stale="main.js"; improvementTick()'); assert.match(t.status.textContent,/stale/);
  t.run('wsp.stale=null; chatCtl={}; improvementTick()'); assert.match(t.status.textContent,/chat response/);
  t.run('chatCtl=null; improvement.lastInput=Date.now(); improvementTick()'); assert.match(t.status.textContent,/Waiting 30s for the idle interval or cooldown/); assert.equal(t.ctx.starts,0);
  t.run('improvement.lastInput=0; improvementTick()'); assert.equal(t.ctx.starts,1); assert.equal(t.badge.textContent,'Ready');
});
test('history error and paused state are not mislabeled as idle', () => {
  const t=setup();
  t.run('improvementView.error="database blocked"; improvementRender()');
  assert.equal(t.badge.textContent,'History unavailable'); assert.match(t.status.textContent,/database blocked/);
  t.run('improvementView.error=""; improvement.blocked=true; improvement.note="Cannot run"; improvementRender()');
  assert.equal(t.badge.textContent,'Paused'); assert.match(t.status.textContent,/Cannot run/);
});
test('zero-match run remains visible during idle interval', () => {
  const t=setup();
  t.run('improvement.note="No matching source files. Select a file or adjust the boost scope and filters."; improvement.lastInput=Date.now(); improvementRender()');
  assert.match(t.status.textContent,/No matching source files/);
});
test('late history failure cannot replace the newly selected file state', async () => {
  const t=setup(); let fail;
  t.ctx.improvementLoad = () => new Promise((_, reject) => {fail=reject;});
  const pending=t.run('improvementRefresh()'); t.run('wsp.editing="other.js"; improvementView={key:"other.js",record:null,error:""}');
  fail(new Error('old file failed')); await pending;
  assert.equal(t.run('improvementView.key'),'other.js'); assert.equal(t.run('improvementView.error'),'');
});

test('empty automatic scopes sleep until the workspace or configuration changes', () => {
  const t = setup();
  t.ctx.boostIdleKey = () => t.ctx.fingerprint;
  t.ctx.fingerprint = 'scope-A';
  t.run('boostSession={emptyKey:"scope-A"}; improvementTick()');
  assert.equal(t.ctx.starts,0); assert.match(t.status.textContent,/No eligible files/);
  t.ctx.fingerprint='scope-B'; t.run('improvementTick()');
  assert.equal(t.ctx.starts,1);
});
