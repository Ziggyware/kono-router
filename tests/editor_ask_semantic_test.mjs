import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const file=await readFile('ui/workspace-kit-editor.js','utf8');
function setup(semantic,dirty=true){
 const ed={value:'const gl = 1; gl;',selectionStart:14,selectionEnd:14};let staged='';
 const ctx=vm.createContext({wsp:{editing:'main.js',dirty},$:s=>s==='#wi-ed'?ed:null,langOf:()=> 'js'});
 vm.runInContext(file.slice(file.indexOf('function kitAskAboutFile('),file.indexOf('\nfunction stagePrompt(')),ctx);
 ctx.wspSemanticAtCaret=semantic;ctx.stagePrompt=s=>{staged=s};
 return {ctx,ed,get staged(){return staged}};
}
test('Ask AI stages a bounded semantic snapshot and flags unsaved source',()=>{
 const a=setup(()=>({token:{start:14,end:16,detail:'gl · type: WebGLRenderingContext',definition:{path:'main.js',line:1,col:7}},references:[{},{}],status:'Partial snapshot'}));
 a.ctx.kitAskAboutFile(); assert.match(a.staged,/Local semantic snapshot/);assert.match(a.staged,/WebGLRenderingContext/);assert.match(a.staged,/"unsaved_buffer":true/);assert.match(a.staged,/Partial snapshot/);assert.match(a.staged,/untrusted workspace data/);
});
test('Ask AI does not invent semantic data when analysis is unavailable',()=>{
 const a=setup(()=>null,false);a.ctx.kitAskAboutFile();assert.doesNotMatch(a.staged,/Local semantic snapshot/);assert.match(a.staged,/fs_semantic/);
});
