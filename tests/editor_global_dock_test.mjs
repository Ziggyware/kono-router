import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const script=await readFile('ui/editor-semantic-dock.js','utf8');
test('global semantic dock persists its controls and clears stale editor content',()=>{
 const elements=Object.fromEntries(['semantic-dock-toggle','semantic-global-dock','semantic-global-position','semantic-global-close','semantic-global-file','semantic-global-status','semantic-global-detail'].map(id=>[id,{hidden:false,dataset:{},attrs:{},listeners:{},textContent:'',value:'',setAttribute(k,v){this.attrs[k]=v},addEventListener(k,cb){this.listeners[k]=cb},focus(){this.focused=true}}]));
 const saved=new Map();const ctx=vm.createContext({document:{getElementById:id=>elements[id]},store:{get:(k,d)=>saved.has(k)?saved.get(k):d,set:(k,v)=>saved.set(k,v)}});vm.runInContext(script,ctx);
 const toggle=elements['semantic-dock-toggle'],dock=elements['semantic-global-dock'],position=elements['semantic-global-position'];
 assert.equal(dock.hidden,true);toggle.listeners.click();assert.equal(dock.hidden,false);assert.equal(toggle.attrs['aria-expanded'],'true');
 position.value='top';position.listeners.change();assert.equal(dock.dataset.position,'top');assert.equal(saved.get('editor.semantic.globalPosition'),'top');
 ctx.wspSemanticDockUpdate({path:'<test>.ts',status:'Analysis ready',detail:'type: number'});assert.equal(elements['semantic-global-file'].textContent,'Open editor: <test>.ts');
 ctx.wspSemanticDockUpdate(null);assert.equal(elements['semantic-global-detail'].textContent,'');
 elements['semantic-global-close'].listeners.click();assert.equal(dock.hidden,true);assert.equal(toggle.focused,true);
});
