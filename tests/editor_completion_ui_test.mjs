import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const script=await readFile('ui/editor-completion.js','utf8');
function node() {return {hidden:false,children:[],attrs:{},handlers:{},textContent:'',addEventListener(k,f){this.handlers[k]=f},removeEventListener(k){delete this.handlers[k]},setAttribute(k,v){this.attrs[k]=v},append(...xs){this.children.push(...xs)},replaceChildren(...xs){this.children=xs},scrollIntoView(){}};}
test('completion inserts selected suggestion and discards stale responses',async()=>{
 const head=node(),list=node(),box=node(),toggle=node(),acts=node(),wrap=node(),ed=node(); let worker, scheduled;
 ed.value='greet';ed.selectionStart=ed.selectionEnd=5;ed.isConnected=true;ed.parentElement=wrap;
 ed.focus=()=>{}; ed.setRangeText=(t,a,b)=>{ed.value=ed.value.slice(0,a)+t+ed.value.slice(b);ed.selectionStart=ed.selectionEnd=a+t.length};
 ed.dispatchEvent=(event)=>ed.handlers[event.type]?.(event);
 const document={activeElement:ed, createElement:(tag)=>tag==='div'?box:tag==='button'?toggle:node()};
 const ctx=vm.createContext({document,store:{get:(_k,d)=>d,set(){}},$:s=>({'#wsp-ed':node(),'.wi-acts':acts,'.editor-completion-head':head,'.editor-completion-list':list})[s],
  setTimeout:(fn,ms)=>{if(ms===0)scheduled=fn;return ms},clearTimeout(){}, Event:class {constructor(type){this.type=type}},
  Worker:class {constructor(){worker=this} postMessage(data){this.data=data} terminate(){this.terminated=true}}});
 vm.runInContext(script,ctx); const detach=ctx.editorCompletionAttach(ed,'x.ts');
 const press=(e)=>ed.handlers.keydown({preventDefault(){},stopImmediatePropagation(){},...e});
 const original=worker;
 press({ctrlKey:true,code:'Space',key:' '}); await scheduled();
 worker.onmessage({data:{id:worker.data.id,ok:true,start:0,end:5,items:[{name:'greeting',kind:'const'}]}});
 assert.equal(box.hidden,false); press({key:'Enter'}); assert.equal(ed.value,'greeting'); assert.equal(box.hidden,true);
 ed.value='greet';ed.selectionStart=ed.selectionEnd=5;
 press({ctrlKey:true,code:'Space',key:' '});await scheduled(); const stale=worker;
 ed.value='greets'; ed.selectionStart=ed.selectionEnd=6;
 stale.onmessage({data:{id:stale.data.id,ok:true,start:0,end:5,items:[{name:'greeting',kind:'const'}]}});
 assert.equal(box.hidden,true); assert.equal(worker,original, 'worker reused across requests'); assert.equal(worker.terminated,undefined); detach(); assert.equal(worker.terminated,true); assert.equal(ed.handlers.keydown,undefined);
});
test('configured suggestion limit is applied without losing truncation indication', async()=>{
 const head=node(),list=node(),box=node(),toggle=node(),acts=node(),wrap=node(),ed=node(); let worker,scheduled;
 ed.value='alpha'; ed.selectionStart=ed.selectionEnd=5; ed.isConnected=true; ed.parentElement=wrap;
 const ctx=vm.createContext({document:{activeElement:ed,createElement:tag=>tag==='div'?box:tag==='button'?toggle:node()},preferences:{editorSuggestionCount:5,editorSuggestionDelay:0},store:{get:(_k,d)=>d,set(){}},$:s=>({'#wsp-ed':node(),'.wi-acts':acts,'.editor-completion-head':head,'.editor-completion-list':list})[s], setTimeout:(f,ms)=>{if(ms===0)scheduled=f;return ms},clearTimeout(){}, Worker:class {constructor(){worker=this} postMessage(d){this.data=d} terminate(){}}});
 vm.runInContext(script,ctx); const detach=ctx.editorCompletionAttach(ed,'x.ts');
 ed.handlers.keydown({ctrlKey:true,code:'Space',key:' ',preventDefault(){},stopImmediatePropagation(){}}); await scheduled();
 worker.onmessage({data:{id:worker.data.id,ok:true,start:0,end:5,items:Array.from({length:8},(_,i)=>({name:'alpha'+i,kind:'const'}))}});
 assert.equal(list.children.length,5); assert.match(head.textContent,/5 of 8 suggestions/); list.scrollTop=100;list.clientHeight=50;list.scrollHeight=150;list.handlers.scroll(); assert.equal(list.children.length,8); detach();
});
