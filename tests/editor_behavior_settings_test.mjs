import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const script=await readFile('ui/workspace-kit-editor.js','utf8');
test('automatic pairs and indentation can be disabled independently',()=>{
 const ctx=vm.createContext({preferences:{editorAutoPairs:false,editorAutoIndent:false}, document:{}, Event:class {constructor(type){this.type=type}}});
 vm.runInContext(script,ctx);
 let prevented=false;
 const ed={value:'hello',selectionStart:5,selectionEnd:5};
 const event=(key)=>({key,preventDefault(){prevented=true}});
 assert.equal(ctx.kitEditorKeydown(event('('),ed),false); assert.equal(prevented,false);
 assert.equal(ctx.kitEditorKeydown(event('Enter'),ed),false); assert.equal(prevented,false);
 ctx.preferences.editorAutoIndent=true;
 ed.setRangeText=(text)=>{ed.inserted=text}; ed.dispatchEvent=()=>{}; ed.setSelectionRange=()=>{};
 assert.equal(ctx.kitEditorKeydown(event('Enter'),ed),true); assert.equal(ed.inserted,'\n');
});
