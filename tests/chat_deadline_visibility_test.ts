import { readIdleBody } from '../engine/dispatch/read-idle.ts';
import type { ReadIdleMonitor } from '../engine/dispatch/read-idle.ts';
import { keepalive } from '../routes/chat/idle.ts';
function assert(ok:unknown,message='assertion failed'): asserts ok {if(!ok)throw new Error(message);}
const source=await Deno.readTextFile('ui/chat-deadlines.js');
const view=new Function(source+';return ChatDeadlineView;')();
Deno.test('deadline display counts down genuine server snapshots and marks stale/paused states honestly',()=>{
 const snapshot={at:1000,global_remaining_ms:60000,read_idle:{budget_ms:30000,remaining_ms:12000,bytes:987}};
 const text=view.text(snapshot,4000,10);
 assert(text.includes('~57s')&&text.includes('⚠ Upstream read idle: ~9s')&&text.includes('987 upstream bytes'));
 assert(view.text(snapshot,20000).includes('stale'));
 assert(view.text({...snapshot,read_idle:{...snapshot.read_idle,remaining_ms:null}},1000).includes('paused'));
 assert(view.text(null,1000).includes('not received'));
});
Deno.test('routing snapshot surfaces tier, remaining tier budget, failure kind and bench retry',()=>{
 const base={at:1000,global_remaining_ms:900000,read_idle:null};
 const routing={phase:'routing',tier:2,tier_label:'cross-lane-proven',tier_remaining_ms:8000,last_failure:{kind:'rate_limit',message:'x',elapsed_ago_ms:100}};
 const text=view.text({...base,routing},1000);
 assert(text.includes('Routing: Tier 2/4 cross-lane-proven')&&text.includes('~8s tier left')&&text.includes('last failure: rate_limit'));
 assert(view.routingLabel(routing)==='Routing tier 2: cross-lane-proven');
 assert(view.routingLabel({...routing,phase:'tier-exhausted'})==='Tier 2 (cross-lane-proven) exhausted: rate_limit');
 const bench={attempt:1,lifted:3,wait_ms:1000,elapsed_ago_ms:0};
 assert(view.routingLabel({phase:'bench-reset-retry',bench_retry:bench})?.includes('Bench-reset retry 1 (3 lifted, 1s wait)'));
 assert(view.routingLabel({phase:'routing',tier:1,tier_label:'mode-ranked',bench_retry:{...bench,elapsed_ago_ms:60000}})==='Routing tier 1: mode-ranked');
 assert(view.routingLabel({phase:'ranking'})===null&&view.routingLabel(undefined)===null);
 assert(view.text({...base,routing:{phase:'ranking'}},1000).includes('Routing: ranking'));
});
Deno.test('read-idle recovery is bounded, text-only, and never enabled for tool turns',()=>{
 assert(view.canResumeIdle('TIMEOUT_UPSTREAM_READ_IDLE: 30000ms',0,1,true,false));
 for(const args of [[1,1,true,false],[0,0,true,false],[0,1,false,false],[0,1,true,true]])assert(!view.canResumeIdle('TIMEOUT_UPSTREAM_READ_IDLE',...args));
 assert(!view.canResumeIdle('Request cancelled',0,1,true,false));
});
Deno.test('communication phase history is deduplicated and bounded without model context',()=>{
 const meta={activity:{started:1000}} as any;
 for(let i=0;i<30;i++){view.record(meta,'phase '+i,1000+i*1000);view.record(meta,'phase '+i,1000+i*1000);}
 assert(meta.communications.length===30&&meta.communications[0].seconds===0,'bounded at 200, deduped, oldest retained');
});
Deno.test('read monitor reports only outstanding network waits, counts bytes, and does not extend idle deadline',async()=>{
 const monitor:ReadIdleMonitor={budgetMs:80,bytes:0};
 let controller!:ReadableStreamDefaultController<Uint8Array>;
 const input=new ReadableStream<Uint8Array>({start(c){controller=c;}},{highWaterMark:0});
 let aborted=false;
 const reader=readIdleBody(input,new AbortController().signal,()=>{aborted=true;},80,()=>true,monitor).getReader();
 const first=reader.read();await new Promise(r=>setTimeout(r,0));
 assert(monitor.pendingSince!==undefined);
 controller.enqueue(new Uint8Array([1,2,3]));await first;
 assert(monitor.pendingSince===undefined&&monitor.bytes===3);
 const second=reader.read();
 // Polling telemetry does not renew the deadline.
 const sample=setInterval(()=>{void monitor.pendingSince;},5);
 try {await second;throw new Error('expected timeout');}catch(e){assert(String(e).includes('TIMEOUT_UPSTREAM_READ_IDLE'));}
 finally {clearInterval(sample);}
 assert(aborted&&monitor.pendingSince===undefined);
});
Deno.test('quiet SSE waits publish deadline frames without pulling the source twice',async()=>{
 let finish!:(v:IteratorResult<string>)=>void,pulls=0;
 const source={next(){pulls++;return new Promise<IteratorResult<string>>(r=>finish=r);},return:async()=>({done:true,value:undefined})} as unknown as AsyncGenerator<string>;
 const stream=keepalive(source,5,undefined,()=> 'data: {"kono":{"type":"deadlines"},"choices":[]}\n\n');
 const frame=await stream.next();assert(frame.value?.includes('deadlines')&&pulls===1);
 finish({done:true,value:undefined});assert((await stream.next()).done);
});
