import { SpecificEndpointRegistry, validateSpecificInput } from '../engine/specific-endpoints.ts';
import { preferredDispatch } from '../routes/chat/specific.ts';
import { Hono } from 'hono';
import { registerSpecificEndpoints } from '../routes/specific-endpoints.ts';
function assert(ok:unknown,message='assertion failed'): asserts ok{if(!ok)throw new Error(message);}
const originalHosts=Deno.env.get('KONO_SPECIFIC_ENDPOINT_HOSTS');
async function hosts(work:()=>Promise<void>){Deno.env.set('KONO_SPECIFIC_ENDPOINT_HOSTS','api.example.com');try{await work();}finally{if(originalHosts===undefined)Deno.env.delete('KONO_SPECIFIC_ENDPOINT_HOSTS');else Deno.env.set('KONO_SPECIFIC_ENDPOINT_HOSTS',originalHosts);}}
const input={endpoint:'https://api.example.com/v1/chat/completions',api_key:'test-only-secret',model:'test-model'};
Deno.test('specific registry probes before admission, rejects leaks/invalid settings and concurrent changes',()=>hosts(async()=>{
 const registry=new SpecificEndpointRegistry();let probes=0;
 const add=()=>({...input,revision:registry.view().revision});
 try{await registry.testAndAdd(add(),async()=>{probes++;throw new Error('test-only-secret');});}catch(e){assert(!String(e).includes(input.api_key));}
 assert(probes===1&&registry.view().endpoints.length===0);
 await registry.testAndAdd(add(),async()=>{probes++;});
 assert(registry.view().endpoints.length===1&&!JSON.stringify(registry.view()).includes(input.api_key));
 registry.configure({revision:registry.view().revision,specific_endpoint:true,use_existing_system_when_specific_exhausted:false});
 assert(registry.capture().specific_endpoint);
 let invalid=false;try{registry.configure({revision:registry.view().revision,specific_endpoint:'false',use_existing_system_when_specific_exhausted:false});}catch{invalid=true;}assert(invalid);
 let release!:()=>void;
 const pending=registry.testAndAdd({...add(),api_key:'second-test-secret'},()=>new Promise<void>(r=>release=r));
 registry.configure({revision:registry.view().revision,specific_endpoint:false,use_existing_system_when_specific_exhausted:false});
 release();let stale=false;try{await pending;}catch{stale=true;}assert(stale&&registry.view().endpoints.length===1);
 registry.remove({revision:registry.view().revision,id:registry.view().endpoints[0].id});assert(registry.view().endpoints.length===0);
}));
Deno.test('specific endpoint validation blocks credential forwarding to unexpected or private origins',()=>hosts(async()=>{
 for(const endpoint of ['http://api.example.com/v1/chat/completions','https://localhost/v1/chat/completions','https://other.example.com/v1/chat/completions','https://api.example.com:444/v1/chat/completions','https://user:pass@api.example.com/v1/chat/completions','https://api.example.com/v1/chat/completions?key=test','https://api.example.com/v1','https://api.example.com/v1/chat/completions#key']){
 let failed=false;try{validateSpecificInput({...input,endpoint});}catch{failed=true;}assert(failed,endpoint);
 }
}));
const endpoint=(id:string)=>({id,endpoint:`https://api.example.com/${id}/chat/completions`,apiKey:`test-key-${id}`,model:'test-model',verifiedAt:'now'});
Deno.test('specific tier tries pairs in order, falls back only after all fail, and never leaks keys',async()=>{
 const original=globalThis.fetch,seen:string[]=[];let existing=0;
 globalThis.fetch=((url:unknown,init?:RequestInit)=>{
  seen.push(String(url));assert(init?.redirect==='error');
  assert(new Headers(init?.headers).get('authorization')===`Bearer test-key-${seen.length===1?'a':'b'}`);
  return Promise.resolve(new Response(JSON.stringify({error:{message:'test-key-a'}}),{status:401}));
 }) as typeof fetch;
 try{
  const policy={specific_endpoint:true,use_existing_system_when_specific_exhausted:true,endpoints:[endpoint('a'),endpoint('b')]};
  const run=preferredDispatch(policy,async()=>{existing++;return {existing:true} as any;},'smart',[],{},new AbortController().signal,new Set(),()=>{});
  assert((await run() as any).existing&&seen.length===2&&existing===1);
  await run();assert(seen.length===2&&Number(existing)===2,'exhausted pairs must not be re-sent during this request');
  const strict=preferredDispatch({...policy,use_existing_system_when_specific_exhausted:false},async()=>{throw new Error('must not fallback');},'smart',[],{},new AbortController().signal,new Set(),()=>{});
  seen.length=0;let failed=false;try{await strict();}catch(e){failed=String(e).includes('fallback')&&!String(e).includes('test-key');}assert(failed);
 }finally{globalThis.fetch=original;}
});
Deno.test('disabled preference never calls specific endpoints and cancellation never falls back',async()=>{
 let called=0;
 const make=(enabled:boolean,signal:AbortSignal)=>preferredDispatch({specific_endpoint:enabled,use_existing_system_when_specific_exhausted:true,endpoints:[endpoint('a')]},async()=>{called++;return {} as any;},'smart',[],{},signal,new Set(),()=>{});
 await make(false,new AbortController().signal)();assert(called===1);
 const ctrl=new AbortController();ctrl.abort(new Error('cancelled'));
 let aborted=false;try{await make(true,ctrl.signal)();}catch{aborted=true;}assert(aborted&&called===1);
});
Deno.test('specific admin route is disabled without a configured secret and denies mismatched credentials',async()=>{
 const original=Deno.env.get('ADMIN_SECRET');const app=new Hono();registerSpecificEndpoints(app);
 try{
 Deno.env.delete('ADMIN_SECRET');assert((await app.request('/v1/admin/specific-endpoints')).status===403);
 Deno.env.set('ADMIN_SECRET','test-admin');assert((await app.request('/v1/admin/specific-endpoints')).status===401);
 const res=await app.request('/v1/admin/specific-endpoints',{headers:{'x-admin-secret':'test-admin'}});assert(res.status===200&&res.headers.get('cache-control')==='no-store');
 }finally{if(original===undefined)Deno.env.delete('ADMIN_SECRET');else Deno.env.set('ADMIN_SECRET',original);}
});
Deno.test('strict specific-only chat uses validated pair without contacting catalog servers (SSE and buffered)',()=>hosts(async()=>{
 const {app}=await import('../main.ts');
 const {specificEndpoints}=await import('../engine/specific-endpoints.ts');
 const original=globalThis.fetch,admin=Deno.env.get('ADMIN_SECRET');
 const seen:string[]=[];
 const content='The configured endpoint returned this complete and valid answer without using the default provider catalog.';
 globalThis.fetch=((url:unknown,init?:RequestInit)=>{
  seen.push(String(url));assert(String(url)===input.endpoint,'must not contact existing providers');
  assert(init?.redirect==='error'&&new Headers(init?.headers).get('authorization')==='Bearer '+input.api_key);
  const payload=JSON.parse(String(init?.body));assert(payload.model===input.model);
  return Promise.resolve(new Response(`data: ${JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}}));
 }) as typeof fetch;
 Deno.env.set('ADMIN_SECRET','test-admin');
 const route=new Hono();registerSpecificEndpoints(route);
 let id:string|undefined;
 try{
  const added=await route.request('/v1/admin/specific-endpoints',{method:'POST',headers:{'content-type':'application/json','x-admin-secret':'test-admin'},body:JSON.stringify({...input,revision:specificEndpoints.view().revision})});
  assert(added.status===200,await added.clone().text());
  id=specificEndpoints.view().endpoints[0].id;
  specificEndpoints.configure({revision:specificEndpoints.view().revision,specific_endpoint:true,use_existing_system_when_specific_exhausted:false});
  for(const stream of [true,false]){
   const response=await app.fetch(new Request('http://localhost/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json','x-admin-secret':'test-admin','x-kono-session':'specific-integration'},body:JSON.stringify({model:'free:smart',stream,kono_tools:false,kono_rag:false,kono_gate:'off',messages:[{role:'user',content:'Answer the question clearly.'}]})}));
   const text=await response.text();assert(text.includes(content),text.slice(-1000));
  }
  assert(seen.length===3,'one probe and two requests expected');
 }finally{
  specificEndpoints.configure({revision:specificEndpoints.view().revision,specific_endpoint:false,use_existing_system_when_specific_exhausted:false});
  if(id)specificEndpoints.remove({revision:specificEndpoints.view().revision,id});
  globalThis.fetch=original;if(admin===undefined)Deno.env.delete('ADMIN_SECRET');else Deno.env.set('ADMIN_SECRET',admin);
 }
}));
