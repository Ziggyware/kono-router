import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const code=await readFile('ui/workspace-console.js','utf8');
const snippet=code.slice(code.indexOf('function wspGoto('),code.indexOf('// Resolve once',code.indexOf('function wspGoto(')));
test('navigating in dirty open buffer preserves edits without reopening',()=>{
 let reopened=0, selection=null, tabs=0;
 const ed={value:'unsaved\nhello there',focus(){},setSelectionRange(a,b){selection=[a,b]},dispatchEvent(){}};
 const ctx=vm.createContext({wsp:{editing:'file.ts',dirty:true},wsFiles:[{path:'file.ts'}],$:()=>ed,wspTab:()=>tabs++,wspEdit:()=>reopened++,toast:()=>{},getComputedStyle:()=>({lineHeight:'18'}),Event:class{}});
 vm.runInContext(snippet,ctx); ctx.wspGoto({path:'file.ts',line:2,col:3});
 assert.deepEqual(selection,[10,10]); assert.equal(reopened,0); assert.equal(tabs,1); assert.equal(ctx.wsp.dirty,true); assert.equal(ed.value,'unsaved\nhello there');
});
test('navigation to another file preserves existing guard behavior',()=>{
 let target;const ctx=vm.createContext({wsp:{editing:'a.ts',dirty:true},wsFiles:[{path:'b.ts'}],$:()=>({}),wspEdit:(...args)=>{target=args},toast:()=>{}});
 vm.runInContext(snippet,ctx); ctx.wspGoto({path:'b.ts',line:2,col:1});
 assert.equal(target[0],'b.ts'); assert.equal(target[2].line,2);
});
