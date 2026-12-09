// @ts-nocheck
import ts from 'typescript';
import vm from 'node:vm';
import { editorCompilerAsset } from '../routes/editor-assets.ts';
import { strict as assert } from 'node:assert';
const ui = await Deno.readTextFile(new URL('../ui/editor-completion.js',import.meta.url));
const analysis = await Deno.readTextFile(new URL('../ui/editor-completion-analysis.js',import.meta.url));
const es5 = await (await editorCompilerAsset('library')).text();
const dom = await (await editorCompilerAsset('dom')).text();
function element() { return {children:[],handlers:{},attrs:{},hidden:false,scrollTop:0,addEventListener(k,fn){this.handlers[k]=fn},removeEventListener(k){delete this.handlers[k]},setAttribute(k,v){this.attrs[k]=v},append(...v){this.children.push(...v)},replaceChildren(...v){this.children=v},scrollIntoView(){}}; }
Deno.test('typing a member and accepting a replacement connects editor UI to real TypeScript analysis', async()=>{
 const compiler=vm.createContext({ts}); vm.runInContext(await Deno.readTextFile(new URL('../ui/editor-project.js',import.meta.url)),compiler); vm.runInContext(analysis,compiler); const complete=vm.runInContext('completeEditor',compiler);
 const head=element(),list=element(),box=element(),toggle=element(),acts=element(),wrap=element(),ed=element(); let worker, scheduled, buttons=0;
 const document={activeElement:ed,createElement(tag){if(tag==='div') return box; if(tag==='button' && buttons++===0) return toggle; return element()}};
 const ctx=vm.createContext({document, preferences:{editorSuggestionCount:5,editorSuggestionDelay:0}, store:{get:(_k,d)=>d,set(){}}, $:s=>({'#wsp-ed':element(),'.wi-acts':acts,'.editor-completion-head':head,'.editor-completion-list':list})[s],
 setTimeout:(fn,ms)=>{if(ms===0) scheduled=fn;return ms},clearTimeout(){},Event:class{constructor(type){this.type=type}},
 Worker:class{constructor(){worker=this} postMessage(data){this.onmessage({data:{id:data.id,ok:true,libraries:{es5:true,dom:true},...complete(data.source,data.path,data.offset,data.files,{es5,dom})}})} terminate(){} }});
 ed.isConnected=true;ed.parentElement=wrap;ed.focus=()=>{};ed.dispatchEvent=e=>ed.handlers[e.type]?.(e);
 ed.setRangeText=(value,start,end)=>{ed.value=ed.value.slice(0,start)+value+ed.value.slice(end);ed.selectionStart=ed.selectionEnd=start+value.length};
 vm.runInContext(ui,ctx);const detach=ctx.editorCompletionAttach(ed,'graphics.js');
 const key=key=>ed.handlers.keydown({key,preventDefault(){},stopImmediatePropagation(){}});
 const base='const gl = document.createElement("canvas").getContext("webgl"); gl.';
 ed.value=base;ed.selectionStart=ed.selectionEnd=base.length;ed.handlers.input({});await scheduled();
 assert.equal(box.hidden,false);assert.match(head.textContent,/suggestions/);assert.equal(list.children.length,5);
 key('ArrowUp'); assert.ok(list.children.length>5,'keyboard can reach entries after the first page');
 ed.value=base+'C';ed.selectionStart=ed.selectionEnd=ed.value.length;ed.handlers.input({});await scheduled();
 assert.equal(box.hidden,false,'first typed character keeps member suggestions visible');assert.match(head.textContent,/suggestions/);
 ed.value=base+'COLX';ed.selectionStart=ed.selectionEnd=ed.value.length-1;ed.handlers.input({});await scheduled();
 let index=list.children.findIndex(button=>button.children[0].textContent==='COLOR_BUFFER_BIT');
 assert.ok(index>=0,'WebGL enum-like constant offered by TypeScript');
 for(let i=0;i<index;i++)key('ArrowDown'); key('Enter');
 assert.equal(ed.value,base+'COLOR_BUFFER_BIT','whole existing identifier is replaced');
 const generic='class Shape { border = 1; draw() {} }; const shape = new Shape(); shape?.b';
 ed.value=generic; ed.selectionStart=ed.selectionEnd=generic.length; ed.handlers.input({}); await scheduled();
 assert.equal(box.hidden,false); assert.ok(list.children.some(button=>button.children[0].textContent==='border'),'generic optional member type');
 const untyped='function draw(value) { value.';
 ed.value=untyped; ed.selectionStart=ed.selectionEnd=untyped.length; ed.handlers.input({}); await scheduled();
 assert.equal(box.hidden,false); assert.match(head.textContent,/No inferred members/);
 detach();
});
