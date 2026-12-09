import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const data=await readFile('ui/improvement-data.js','utf8');
const commit=await readFile('ui/improvement-commit.js','utf8');
function harness(failCheck=false) {
  const records=[], writes=[];
  const ctx=vm.createContext({structuredClone, console,
    improvement:{applying:false}, improvementHash: async s=>s,
    improvementFresh(){}, improvementCurrent:async()=>({source:'current',sha:'current',reason:'before',at:1}),
    improvementTool:async (_j,name,args)=> { if(name==='fs_list')return {sig:'base'}; writes.push(args); },
    improvementCheck:async()=>({regressed:failCheck}), improvementRegressed:(_a,b)=>b.regressed,
    improvementStore:async (_key,r)=> { const copy=structuredClone(r); records.push(copy); return structuredClone(copy); },
    improvementLoad:async()=>structuredClone(records.at(-1)), improvementStage(){},
    wsp:{editing:null}, improvementKey:()=>'', Event:class {},
  });
  vm.runInContext(data,ctx); vm.runInContext(commit,ctx);
  // The hash helper normally uses crypto; test the journal with simple stable IDs.
  vm.runInContext('improvementHash = async s => s',ctx);
  return {ctx,records,writes,run:(s)=>vm.runInContext(s,ctx)};
}
test('full history preserves the pending journal and compacts only after successful checks',async()=>{
 const h=harness();
 h.ctx.improvementCurrent=async()=>({source:h.writes.length?'target':'current',sha:h.writes.length?'target':'current',reason:'before',at:1});
 const record={versions:Array.from({length:10},(_,i)=>({source:i===9?'current':`v${i}`,sha:i===9?'current':`v${i}`})),cursor:9,pending:null};
 h.ctx.r=record;
 await h.run(`improvementCommit({key:'key',path:'main.js',source:'current'},r,{source:'target',sha:'target',reason:'change',at:2},{workspaceSig:'base'})`);
 assert.equal(h.records[0].versions.length,10); assert.equal(h.records[0].pending.before.sha,'current');
 const last=h.records.at(-1); assert.equal(last.versions.length,10); assert.equal(last.versions[0].sha,'v0');
 assert.equal(last.versions.at(-2).sha,'current'); assert.equal(last.versions.at(-1).sha,'target'); assert.equal(last.pending,null);
});
test('failed validation rolls back without pruning history',async()=>{
 const h=harness(true);
 h.ctx.r={versions:Array.from({length:10},(_,i)=>({source:`v${i}`,sha:`v${i}`})),cursor:9,pending:null};
 await assert.rejects(h.run(`improvementCommit({key:'key',path:'main.js',source:'current'},r,{source:'target',sha:'target',reason:'change',at:2},{workspaceSig:'base'})`),/regressed/);
 assert.equal(h.writes.length,2); assert.equal(h.writes[1].content,'current');
 const final=h.records.at(-1); assert.equal(final.versions.length,10); assert.equal(final.versions[1].sha,'v1'); assert.equal(final.pending,null);
});
