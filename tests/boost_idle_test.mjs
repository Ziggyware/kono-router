import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const loop = await readFile('ui/improvement-loop.js','utf8');
function setup() {
  const ctx=vm.createContext({preferences:{improve:true,improveInterval:30},improvement:{blocked:false,note:'',next:0,lastInput:1000},document:{hidden:false},wsp:{open:true,dirty:false,stale:false,building:false,holdFix:false},current:'chat',chatCtl:null,boostSession:null,boostIdleKey:()=>'',improvementRender(){},setInterval(){},boostStart(){}});
  vm.runInContext(loop,ctx); return {ctx,eval:s=>vm.runInContext(s,ctx)};
}
test('legacy automatic settings never schedule runs',()=>{
  const h=setup(); let starts=0; h.ctx.boostStart=()=>starts++;
  h.eval('improvementPreferences(); improvementTick(); improvementTick()');
  assert.equal(starts,0); assert.equal(h.eval('improvementWaitReason()'),'');
  h.ctx.wsp.dirty=true; assert.match(h.eval('improvementWaitReason()'),/Save or discard/);
});
test('preference updates do not cancel manual work',()=>{
  const h=setup(); let canceled=false;
  h.ctx.improvement.job={manual:true,saving:false,abort:{abort(){canceled=true}}};
  h.eval('improvementPreferences()'); assert.equal(canceled,false);
});
