import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const view = await readFile('ui/boost-view.js','utf8');
const run = await readFile('ui/boost-run.js','utf8');
function harness() {
  const nodes = Object.fromEntries(['boost-activity','boost-activity-title','boost-activity-detail','boost-activity-progress','boost-activity-stop','boost-activity-settings'].map(id => ['#'+id, {textContent:'',dataset:{},hidden:false,handlers:{},addEventListener(k,fn){this.handlers[k]=fn;}}]));
  const vals=new Map();
  const ctx=vm.createContext({ $:s=>nodes[s] || null, apiBase:()=>'/api', sessionId:()=>'one',
    improvement:{job:null,blocked:false,note:'',next:0}, preferences:{improve:true,improveInterval:30},
    wsp:{open:true,dirty:false,stale:null,editing:'x.js',sel:'x.js'}, current:'chat',chatCtl:null,
    document:{hidden:false}, crypto:{randomUUID:()=> 'run-1'}, Date,
    boostConfig:{scope:'file'}, boostParse:x=>x, wsFiles:[{path:'x.js',bytes:10,mtime:1}],
    store:{get:(k,d)=>vals.has(k)?vals.get(k):d,set:(k,v)=>{vals.set(k,v);return true;}},
    improvementRender(){}, openSettings(){}, requestAnimationFrame(){},
    boostPlan: async()=>({paths:[],skipped:[]}),
  });
  vm.runInContext(run,ctx); vm.runInContext(view,ctx);
  return {ctx,nodes,exec:s=>vm.runInContext(s,ctx)};
}
test('activity displays actual stages and progress without injecting markup', () => {
  const h=harness();
  h.exec(`boostSession={base:'/api',session:'one',active:true,paths:['a.js','b.js'],results:[{path:'a.js'}],note:'Working'}; improvement.job={stage:'Validating',path:'<x>.js'}; boostActivityRender('')`);
  assert.equal(h.nodes['#boost-activity-title'].textContent,'Source boost running');
  assert.equal(h.nodes['#boost-activity-detail'].textContent,'Validating · <x>.js');
  assert.equal(h.nodes['#boost-activity-progress'].value,1); assert.equal(h.nodes['#boost-activity-progress'].max,2);
  assert.equal(h.nodes['#boost-activity-stop'].hidden,false);
  h.exec(`boostSession.active=false; improvement.job=null; boostActivityRender('Save edits first')`);
  assert.equal(h.nodes['#boost-activity-stop'].hidden,true);
});
test('empty explicit run records an actionable outcome', async () => {
  const h=harness(); await h.exec('boostStart()');
  assert.equal(h.exec('boostSession.active'),false);
  assert.match(h.exec('boostSession.note'),/No matching source files/);
});

test('stop while planning prevents work from starting', async () => {
 const h=harness(); let resolve; h.ctx.boostPlan=()=>new Promise(r=>{resolve=r});
 const promise=h.exec('boostStart()'); h.exec('boostStop()');
 resolve({paths:['x.js'],skipped:[]}); await promise;
 assert.equal(h.exec('boostSession.active'),false);
 assert.match(h.exec('boostSession.note'),/Stop requested during planning/);
 assert.equal(h.exec('boostSession.results.length'),0);
});

test('planning is recorded as active before the listing completes', async () => {
 const h=harness(); let resolve; h.ctx.boostPlan=()=>new Promise(r=>{resolve=r});
 const promise=h.exec('boostStart()');
 assert.equal(h.exec('boostRuns()[0].active'),true);
 assert.equal(h.exec('boostRuns()[0].note'),'Planning scope…');
 resolve({paths:[],skipped:[]}); await promise;
 assert.equal(h.exec('boostRuns()[0].active'),false);
});
test('resume stops if the session changes during a history read', async () => {
 const h=harness(); let session='one', resolve;
 h.ctx.sessionId=()=>session;
 h.ctx.boostPlan=async()=>({paths:['x.js'],session:'one',base:'/api'});
 h.ctx.improvementExclusive=async(_k,fn)=>fn();
 h.ctx.improvementLoad=()=>new Promise(r=>{resolve=r});
 let writes=0; h.ctx.improvementStore=async()=>{writes++};
 const promise=h.exec('boostResetBudgets()');
 await new Promise(r=>setImmediate(r)); session='two'; resolve({pending:null});
 await assert.rejects(promise,/Session\/router changed/); assert.equal(writes,0);
});
test('empty plan includes actionable skipped-file reasons without visiting settings',async()=>{
 const h=harness();h.ctx.boostPlan=async()=>({paths:[],skipped:[{path:'main.js',reason:'Comparison awaiting choice'}]});
 await h.exec('boostStart()');assert.match(h.exec('boostSession.note'),/main\.js: Comparison awaiting choice/);
});
