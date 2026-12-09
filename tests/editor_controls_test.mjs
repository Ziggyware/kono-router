import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const source=await readFile('ui/editor-semantic.js','utf8');
test('semantic controls persist toggle and position, with syntax fallback',()=>{
  const saved=new Map(), timers=new Map(); let next=0, placement='';
  const element=()=>({hidden:false,value:'',textContent:'',innerHTML:'',disabled:false,attrs:{},listeners:{},isConnected:true,selectionStart:0,setAttribute(k,v){this.attrs[k]=v},addEventListener(k,fn){this.listeners[k]=fn}});
  const bar=element(), controls=element(), toggle=element(), dock=element(), status=element(), detail=element(), code=element(), pre=element(), acts=element(), pane=element(), ed=element();
  ed.value='const x = 1'; ed.parentElement={before(){placement='top'},after(){placement='bottom'}};
  controls.querySelector=s=>s==='.sem-toggle'?toggle:dock; acts.append=()=>{}; pane.querySelector=()=>acts;
  const ctx=vm.createContext({document:{createElement:(_)=> !bar.created ? (bar.created=true,bar) : controls}, store:{get:(k,d)=>saved.has(k)?saved.get(k):d,set:(k,v)=>saved.set(k,v)}, $:(s)=>({'#wi-hl':pre,'code':code,'#wsp-ed':pane,'.sem-status':status,'.sem-detail':detail})[s], highlightCode:()=>'<b>syntax</b>',langOf:()=> 'js',setTimeout:(fn)=>{timers.set(++next,fn);return next},clearTimeout:(id)=>timers.delete(id)});
  vm.runInContext(source,ctx); const sync=ctx.editorAttach(ed,'a.ts'); sync();
  assert.equal(toggle.attrs['aria-pressed'],'true'); assert.equal(placement,'top'); assert.equal(timers.size,1);
  toggle.listeners.click(); assert.equal(saved.get('editor.semantic.enabled'),false); assert.equal(bar.hidden,true); assert.equal(timers.size,0); assert.match(code.innerHTML,/syntax/);
  toggle.listeners.click(); assert.equal(bar.hidden,false); assert.equal(timers.size,1);
  dock.value='bottom'; dock.listeners.change(); assert.equal(placement,'bottom'); assert.equal(saved.get('editor.semantic.dock'),'bottom');
  vm.runInContext('editorDetach()',ctx); assert.equal(timers.size,0); assert.equal(ctx.wspSemanticAtCaret,null);
});
