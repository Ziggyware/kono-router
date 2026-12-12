import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const code=await readFile('ui/core.js','utf8');
function make(fetch, extra = {}) {
 const storage=new Map();
 const context=vm.createContext({fetch, location:{protocol:'https:',origin:'https://router.test'}, localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},document:{cookie:''},parsePreferences:()=>({timeout:0.02,chatIdleTimeout:0.12}), AbortController,AbortSignal,DOMException,ReadableStream,Response,TextDecoderStream,URL, TypeError, setTimeout,clearTimeout,Math,Date,...extra});
 vm.runInContext(code,context); return context;
}
const sleep = ms => new Promise(r=>setTimeout(r,ms));
test('active chat stream survives the general wall-clock timeout; heartbeats reset the idle clock',async()=>{
 let signal;
 const ctx=make(async (_url,opts)=>{signal=opts.signal;let interval;let count=0; return new Response(new ReadableStream({start(c){interval=setInterval(()=>{c.enqueue(new TextEncoder().encode(': keepalive\n\n'));if(++count===6){clearInterval(interval);c.enqueue(new TextEncoder().encode('data: done\n\n'));c.close()}},40)},cancel(){clearInterval(interval)}}),{headers:{'content-type':'text/event-stream'}})});
 const res=await ctx.chatRequest('/v1/chat/completions',{method:'POST'});const text=await res.text();
 assert.match(text,/data: done/); assert.equal(signal.aborted,false); await sleep(140); assert.equal(signal.aborted,false,'timer cleared after body ends');
});
test('idle before headers reports a clear timeout without retry',async()=>{
 let calls=0;
 const ctx=make((_u,{signal})=>{calls++;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));});
 await assert.rejects(ctx.chatRequest('/v1/chat/completions'),e=>e.name==='TimeoutError' && /no data/.test(e.message)); assert.equal(calls,1);
});
test('idle while receiving body aborts and identifies chat timeout',async()=>{
 let canceled=false;
 const ctx=make(async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('partial'))},cancel(){canceled=true}})));
 const res=await ctx.chatRequest('/v1/chat/completions');
 await assert.rejects(res.text(),e=>e.name==='TimeoutError' && /inactivity timeout/.test(e.message)); assert.equal(canceled,true);
});
test('user stop cancels a stalled response rather than being reported as a timeout',async()=>{
 let canceled=false;
 const ctx=make(async()=>new Response(new ReadableStream({cancel(){canceled=true}})));
 const stop=new AbortController();const res=await ctx.chatRequest('/v1/chat/completions',{signal:stop.signal});
 const pending=res.text(); stop.abort(); await assert.rejects(pending,e=>e.name==='AbortError'); assert.equal(canceled,true);
});
test('ordinary requests retain the configured total timeout',async()=>{
 const ctx=make((_u,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
 const keepAlive=setTimeout(()=>{},100);
 try { await assert.rejects(ctx.req('/v1/models'),e=>e.name==='TimeoutError'); } finally { clearTimeout(keepAlive); }
});

test('generic request timeout defaults to the shared run wall budget (1800s), not the old 120s',async()=>{
 const prefsSource=await readFile('ui/preferences.js','utf8');
 const ctx=vm.createContext({globalThis:{},setTimeout,clearTimeout,Math,Date,Object});
 vm.runInContext(prefsSource,ctx);
 assert.equal(ctx.parsePreferences({}).timeout,1800);
 assert.match(prefsSource,/KONO_RUN_WALL_BUDGET_MS/);
});
test('buffered JSON with whitespace keepalives survives long-running chat',async()=>{
 let timer,count=0;
 const ctx=make(async()=>new Response(new ReadableStream({start(c){timer=setInterval(()=>{ if (++count<5) c.enqueue(new TextEncoder().encode(' ')); else {clearInterval(timer); c.enqueue(new TextEncoder().encode('{"answer":"ok"}'));c.close()}},40)},cancel(){clearInterval(timer)}}),{headers:{'content-type':'application/json'}}));
 const res=await ctx.chatRequest('/v1/chat/completions'); assert.equal((await res.json()).answer,'ok');
});
test('real HTTP stream resets inactivity and aborts a stalled body',async()=>{
 const {createServer}=await import('node:http');
 const server=createServer((req,res)=>{
   res.writeHead(200,{'content-type':'text/event-stream'}); res.write(': first\n\n');
   if(req.url==='/active') {let count=0;const timer=setInterval(()=>{res.write(': keepalive\n\n');if(++count===5){clearInterval(timer);res.end('data: done\n\n')}},40);res.on('close',()=>clearInterval(timer));}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try {
   const origin=`http://127.0.0.1:${server.address().port}`;
   const ctx=make(fetch,{location:{protocol:'http:',origin}});
   assert.match(await (await ctx.chatRequest('/active')).text(),/data: done/);
   const stalled=await ctx.chatRequest('/stalled');
   await assert.rejects(stalled.text(),e=>e.name==='TimeoutError' && /no data/.test(e.message));
 } finally {server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));}
});
