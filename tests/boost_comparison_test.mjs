import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const script = await readFile('ui/improvement.js','utf8');
const data = await readFile('ui/improvement-data.js','utf8');
function fixture() {
 let saved={rev:0, used:0, paused:false, versions:[], cursor:-1, pending:null, review:null,note:''}, requests=[], writes=[];
 let current={source:'original',sha:'hash:original',reason:'Saved baseline',at:1};
 const ctx=vm.createContext({globalThis:null,crypto:{}, Date, structuredClone, BOOST_SOURCE:/\.js$/,boostConfig:{},boostParse:x=>x,apiBase:()=>'/api',sessionId:()=> 's',
  wsp:{editing:'a.js',dirty:false,stale:false,building:false,holdFix:false,live:false}, chatCtl:null,preferences:{improve:false,improveInterval:30},
  $:()=>({value:'original'}), improvementRender(){},boostRenderRun(){}, improvementRefresh(){}, wsRefresh:async()=>{},
  boostFileJob:({batch,path})=>({batch,path,profile:{},manual:true,key:'k',source:'original',abort:new AbortController()}),
  improvementLoad:async()=>structuredClone(saved),improvementStore:async(_k,r)=>{ saved=structuredClone({...r,rev:r.rev+1});return structuredClone(saved); },
  improvementCurrent:async()=>structuredClone(current),improvementFresh:()=>{},improvementCheck:async()=>({errors:0,workspaceSig:'s'}),boostValidate:async(_j,s)=>{if(s==='bad')throw new Error('unsafe')},
  improvementHash:async(s)=>'hash:'+s,improvementRequest:async(_j,i)=>{requests.push(i);return {changed:true,source:i===2?'bad':'candidate'+i,reason:'reason'+i}},
  improvementCommit:async(_j,r,target)=>{writes.push(target.source);saved=structuredClone({...r,rev:r.rev+1});return structuredClone(saved)},
 }); ctx.globalThis=ctx; vm.runInContext(data,ctx); vm.runInContext(script,ctx); vm.runInContext("improvementHash = async (s) => 'hash:' + s", ctx);
 return {ctx,run:(s)=>vm.runInContext(s,ctx),get:()=>saved,requests,writes,setCurrent:(v)=>{current=v}};
}
test('manual run generates three independent proposals, records rejects, and does not write',async()=>{
 const h=fixture(); const r=await h.run(`improvementRunLocked('improve', null, {batch:{manual:true},path:'a.js'})`);
 assert.equal(r.status,'review'); assert.deepEqual(h.requests,[1,2,3]); assert.deepEqual(h.writes,[]);
 assert.deepEqual(h.get().review.candidates.map(c=>c.status),['valid','rejected','valid']); assert.equal(h.get().used,3);
});
test('choice revalidates and applies only the chosen candidate and checks original has not changed',async()=>{
 const h=fixture(); await h.run(`improvementRunLocked('improve', null, {batch:{manual:true},path:'a.js'})`);
 // Override job factory for the explicit selection as if the editor were open.
 h.ctx.improvementJob=()=>({path:'a.js',key:'k',source:'original',manual:true,abort:new AbortController()});
 const r=await h.run(`improvementRunLocked('choose', 2)`); assert.equal(r.status,'applied'); assert.deepEqual(h.writes,['candidate3']); assert.equal(h.get().review,null);
 const other=fixture(); await other.run(`improvementRunLocked('improve', null, {batch:{manual:true},path:'a.js'})`);
 other.ctx.improvementJob=()=>({path:'a.js',key:'k',source:'changed',manual:true,abort:new AbortController()});
 other.setCurrent({source:'changed',sha:'hash:changed',reason:'Saved baseline',at:1});
 const fail=await other.run(`improvementRunLocked('choose', 0)`); assert.equal(fail.status,'failed'); assert.match(fail.reason,/Original file changed/); assert.deepEqual(other.writes,[]);
});
