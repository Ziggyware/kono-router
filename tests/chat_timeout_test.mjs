import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const code=await readFile('ui/core.js','utf8');
function make(fetch, extra = {}) {
 const storage=new Map();
 const context=vm.createContext({fetch, location:{protocol:'https:',origin:'https://router.test'}, localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},document:{cookie:''},parsePreferences:()=>({}), AbortController,AbortSignal,DOMException,ReadableStream,Response,TextDecoderStream,URL, TypeError, setTimeout,clearTimeout,Math,Date,...extra});
 vm.runInContext(code,context); return context;
}
const sleep = ms => new Promise(r=>setTimeout(r,ms));
// Virtual clock: the silence guard in chatRequest uses the context's
// setTimeout, so a fake one lets a 180s guard fire without waiting.
function fakeClock() {
  let now = 0; let nextId = 1;
  const timers = new Map();
  const setTimeout = (cb, ms = 0, ...args) => { const id = nextId++; timers.set(id, { cb, due: now + Math.max(0, ms), args }); return id; };
  const clearTimeout = (id) => timers.delete(id);
  const advance = (ms) => {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const [id, t] of timers) if (t.due <= target && (!next || t.due < next.t.due)) next = { id, ...t };
      if (!next) break;
      timers.delete(next.id); now = next.due; next.cb(...next.args);
    }
    now = target;
  };
  return { setTimeout, clearTimeout, advance };
}
function makeFake(fetch, extra = {}) {
  const clock = fakeClock();
  const ctx = make(fetch, { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, ...extra });
  return { ctx, clock };
}
test('active chat stream survives the general wall-clock timeout; heartbeats reset the idle clock',async()=>{
 let signal;
 const ctx=make(async (_url,opts)=>{signal=opts.signal;let interval;let count=0; return new Response(new ReadableStream({start(c){interval=setInterval(()=>{c.enqueue(new TextEncoder().encode(': keepalive\n\n'));if(++count===6){clearInterval(interval);c.enqueue(new TextEncoder().encode('data: done\n\n'));c.close()}},40)},cancel(){clearInterval(interval)}}),{headers:{'content-type':'text/event-stream'}})});
 const res=await ctx.chatRequest('/v1/chat/completions',{method:'POST'});const text=await res.text();
 assert.match(text,/data: done/); assert.equal(signal.aborted,false); await sleep(140); assert.equal(signal.aborted,false,'timer cleared after body ends');
});
test('idle before headers reports a clear timeout without retry',async()=>{
 let calls=0;
 const {ctx, clock} = makeFake((_u,{signal})=>{calls++;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));});
 const pending = ctx.chatRequest('/v1/chat/completions');
 clock.advance(179000);
 await sleep(0);
 assert.equal(calls, 1);
 clock.advance(1000);
 await assert.rejects(pending, e=>e.name==='TimeoutError' && /no data for 180 seconds/.test(e.message));
 assert.equal(calls,1, 'no retry after the guard fires');
});
test('idle while receiving body aborts and identifies chat timeout',async()=>{
 let canceled=false;
 const {ctx, clock} = makeFake(async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('partial'))},cancel(){canceled=true}})));
 const res=await ctx.chatRequest('/v1/chat/completions');
 const textPromise = res.text();
 await sleep(0); // let the first chunk be consumed and the guard re-armed
 clock.advance(180000);
 await assert.rejects(textPromise, e=>e.name==='TimeoutError' && /inactivity timeout/.test(e.message));
 assert.equal(canceled,true);
});
test('user stop cancels a stalled response rather than being reported as a timeout',async()=>{
 let canceled=false;
 const ctx=make(async()=>new Response(new ReadableStream({cancel(){canceled=true}})));
 const stop=new AbortController();const res=await ctx.chatRequest('/v1/chat/completions',{signal:stop.signal});
 const pending=res.text(); stop.abort(); await assert.rejects(pending,e=>e.name==='AbortError'); assert.equal(canceled,true);
});
test('ordinary requests abort at the fixed 1800s wall clock',async()=>{
 let capturedMs;
 const spyAbortSignal = { ...AbortSignal, timeout: (ms) => { capturedMs = ms; return AbortSignal.timeout(ms); } };
 const ctx=make((_u,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})), { AbortSignal: spyAbortSignal });
 const stop=new AbortController();
 const pending = ctx.req('/v1/models', { signal: stop.signal });
 assert.equal(capturedMs, 1800 * 1000, 'req() must hardcode the 1800s wall clock');
 stop.abort();
 await assert.rejects(pending, e=>e.name==='AbortError');
});
test('the timeout preferences are gone; the wall clock is hardcoded, not configured',async()=>{
 const prefsSource=await readFile('ui/preferences.js','utf8');
 const coreSource=await readFile('ui/core.js','utf8');
 assert.doesNotMatch(prefsSource, /^\s*timeout\s*:/m, 'preferences.timeout must not exist');
 assert.doesNotMatch(prefsSource, /^\s*chatIdleTimeout\s*:/m, 'preferences.chatIdleTimeout must not exist');
 assert.match(coreSource, /AbortSignal\.timeout\(1800 \* 1000\)/, 'req() hardcodes 1800s');
 const completeSource=await readFile('ui/chat-complete.js','utf8');
 assert.match(completeSource, /KONO_RUN_WALL_BUDGET_MS/, 'help text names only the real knob');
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
   const {ctx, clock} = makeFake(fetch,{location:{protocol:'http:',origin}});
   assert.match(await (await ctx.chatRequest('/active')).text(),/data: done/);
   const stalled=await ctx.chatRequest('/stalled');
   const textPromise = stalled.text();
   await sleep(50); // let the first chunk be consumed and the guard re-armed
   clock.advance(180000);
   await assert.rejects(textPromise, e=>e.name==='TimeoutError' && /no data/.test(e.message));
 } finally {server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));}
});
