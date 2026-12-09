import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const code=await readFile('ui/boost-prompt.js','utf8');
const data=await readFile('ui/improvement-data.js','utf8');
function setup(result) {
 const ctx=vm.createContext({chatRequest:async()=>({ok:true,status:200,json:async()=>result}),isHtmlResponse:()=>false,cleanErrorText:s=>s || '',$:()=>({value:'test-model'}),boostInstructions:()=>'', AbortController});
 vm.runInContext(data,ctx);vm.runInContext(code,ctx);
 return {ctx,job:{path:'main.js',source:'let x = 1;',profile:{intensity:'balanced',weights:{correctness:5},target:'existing',objectives:''},base:'',abort:new AbortController()}};
}
for (const [name,response] of [
 ['structured degradation',{kono:{degraded:true},choices:[{finish_reason:'stop',message:{content:'[kono-router] No upstream model endpoint returned a valid completion'}}]}],
 ['legacy plain-text degradation',{choices:[{finish_reason:'stop',message:{content:'[kono-router] No upstream model endpoint returned a valid completion for this request'}}]}],
]) test(name+' is reported as an upstream failure rather than JSON parse error',async()=>{
 const {ctx,job}=setup(response);
 await assert.rejects(ctx.improvementRequest(job),e=>e.code==='BOOST_UPSTREAM_UNAVAILABLE' && /source was not changed/i.test(e.message));
});
test('invalid model JSON produces a helpful error without echoing response text',async()=>{
 const {ctx,job}=setup({choices:[{finish_reason:'stop',message:{content:'sensitive non-json'}}]});
 await assert.rejects(ctx.improvementRequest(job),e=>/invalid improvement proposal/.test(e.message) && !e.message.includes('sensitive'));
});
test('valid response still creates a bounded exact-anchor proposal',async()=>{
 const {ctx,job}=setup({choices:[{finish_reason:'stop',message:{content:JSON.stringify({reason:'safe',edits:[{old:'let x',new:'const x'}]})}}]});
 assert.equal((await ctx.improvementRequest(job)).source,'const x = 1;');
});
for (const kind of ['network', 'timeout', 'html', 'http', 'malformed']) test(`${kind} is classified as an upstream failure without leaking response bodies`, async () => {
 const {ctx, job}=setup({});
 if(kind==='network') ctx.chatRequest=async()=>{throw new TypeError('secret network details')};
 if(kind==='timeout') ctx.chatRequest=async()=>{const e=new Error('Chat received no data');e.name='TimeoutError';throw e};
 if(kind==='html') {ctx.isHtmlResponse=()=>true;ctx.chatRequest=async()=>({body:{cancel:async()=>{}}});}
 if(kind==='http') ctx.chatRequest=async()=>({ok:false,status:429,json:async()=>({error:{message:'rate limited'}})});
 if(kind==='malformed') ctx.chatRequest=async()=>({ok:true,status:200,json:async()=>{throw new Error('secret body')}});
 await assert.rejects(ctx.improvementRequest(job),e=>e.code==='BOOST_UPSTREAM_UNAVAILABLE' && !e.message.includes('secret') && (kind!=='http' || /429/.test(e.message)));
});
test('user cancellation remains cancellation, not an upstream failure',async()=>{
 const {ctx,job}=setup({});job.abort.abort();ctx.chatRequest=async()=>{const e=new Error('stopped');e.name='AbortError';throw e};
 await assert.rejects(ctx.improvementRequest(job),e=>e.name==='AbortError' && !e.code);
});
