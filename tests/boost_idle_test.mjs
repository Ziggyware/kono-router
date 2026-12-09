import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const loop = await readFile('ui/improvement-loop.js','utf8');
function setup() {
  const ctx=vm.createContext({preferences:{improve:true,improveInterval:30},improvement:{blocked:false,note:'',next:0,lastInput:1000},document:{hidden:false},wsp:{open:true,dirty:false,stale:false,building:false,holdFix:false},current:'chat',chatCtl:null,boostSession:null,boostIdleKey:()=>'',improvementRender(){},setInterval(){},boostStart(){}});
  vm.runInContext(loop,ctx); return {ctx,eval:s=>vm.runInContext(s,ctx)};
}
test('boost idle countdown becomes ready without activity and saved-file safety remains',()=>{
  const h=setup();
  assert.match(h.eval('improvementWaitReason(2000)'),/29s/);
  assert.equal(h.eval('improvementWaitReason(31000)'),'');
  h.ctx.wsp.dirty=true; assert.match(h.eval('improvementWaitReason(31000)'),/Save or discard/);
  h.ctx.wsp.dirty=false; h.ctx.improvement.next=50000;
  assert.match(h.eval('improvementWaitReason(31000)'),/19s/);
});
test('unrelated preference application does not reset idle or unblock errors',()=>{
  const h=setup(); h.eval('improvementPreferences()');
  h.ctx.improvement.blocked=true; h.ctx.improvement.lastInput=123;
  h.eval('improvementPreferences()');
  assert.equal(h.ctx.improvement.lastInput,123); assert.equal(h.ctx.improvement.blocked,true);
  h.ctx.preferences.improveInterval=40; h.eval('improvementPreferences()');
  assert.ok(h.ctx.improvement.lastInput>123); assert.equal(h.ctx.improvement.blocked,false);
});
test('enabling continuous boost starts without an initial idle delay while still respecting dirty state',()=>{
  const h=setup(); h.ctx.preferences.improve=false; h.eval('improvementPreferences()');
  h.ctx.preferences.improve=true; h.ctx.improvement.next=Date.now()+99999; h.eval('improvementPreferences()');
  assert.equal(h.eval('improvementWaitReason()'),'');
  h.ctx.wsp.dirty=true; assert.match(h.eval('improvementWaitReason()'),/Save or discard/);
});
test('applying unrelated preferences while automatic boosting is off does not cancel manual work',()=>{
  const h=setup(); h.ctx.preferences.improve=false;
  let canceled=false; h.ctx.improvement.job={manual:true,saving:false,abort:{abort(){canceled=true}}};
  h.eval('improvementPreferences()'); assert.equal(canceled,false);
  h.ctx.improvement.job.manual=false; h.eval('improvementPreferences()'); assert.equal(canceled,true);
});
