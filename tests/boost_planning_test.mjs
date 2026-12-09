import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=await readFile('ui/boost-source.js','utf8');
function harness(files, history={}) {
 let sess='one', sel='root', load=async key=>history[JSON.parse(key)[2]] || {used:0,paused:false,pending:null};
 const ctx=vm.createContext({sessionId:()=>sess,apiBase:()=>'/api',wsp:{sel,editing:''},
   boostParse:x=>x,boostMatches:()=>true,req:async()=>({results:[{ok:true,result:{files,total_files:files.length,sig:'s'}}]}),
   improvementLoad:key=>load(key),
 });
 vm.runInContext(source,ctx);
 return {ctx, plan:(include=false)=>vm.runInContext(`boostPlan({maxFiles:2},${include})`,ctx), session:s=>{sess=s},load:f=>{load=f}};
}
test('plans less-attempted files first and gives distinct skip reasons',async()=>{
 const files=['a.js','b.js','c.js','d.js','e.js'].map(path=>({path,bytes:10}));
 const h=harness(files,{'a.js':{used:2,paused:false,pending:null},'b.js':{used:0,paused:false,pending:null},'c.js':{used:1,paused:false,pending:null},'d.js':{used:0,paused:true,pending:null},'e.js':{used:0,paused:false,pending:{}}});
 const p=await h.plan();
 assert.deepEqual([...p.paths],['b.js','c.js']);
 assert.equal(p.skipped.find(x=>x.path==='a.js').reason,'Run file budget');
 assert.equal(p.skipped.find(x=>x.path==='d.js').reason,'File paused');
 assert.equal(p.skipped.find(x=>x.path==='e.js').reason,'Recovery needed');
});
test('rejects malformed and duplicate file entries',async()=>{
 for (const files of [[{path:'a.js',bytes:1},{path:'a.js',bytes:1}], [{path:'../a.js',bytes:1}], [{path:'a.js',bytes:-1}], [{path:'a.js',bytes:1.5}], [{path:'a.js'}]]) await assert.rejects(harness(files).plan(),/Invalid or duplicate/);
});
test('rejects session and selection changes during asynchronous history reads',async()=>{
 for(const change of ['session','selection']) {
  const h=harness([{path:'a.js',bytes:1}]); let resolve;
  let started; const ready=new Promise(r=>{started=r});
  h.load(()=>new Promise(r=>{resolve=r;started()})); const p=h.plan(); await ready;
  if(change==='session') h.session('two'); else h.ctx.wsp.sel='elsewhere';
  resolve({used:0,paused:false,pending:null}); await assert.rejects(p,/changed while planning/);
 }
});
