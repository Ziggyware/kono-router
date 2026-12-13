import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const source = await readFile('ui/chat-complete.js', 'utf8');
const errorInfoSource = await readFile('ui/chat-error-info.js', 'utf8');
const streamSource = await readFile('ui/chat-stream.js', 'utf8');
const deadlineSource = await readFile('ui/chat-deadlines.js', 'utf8');
const code = errorInfoSource + '\n' + streamSource + '\n' + deadlineSource + '\n' + source.slice(0, source.indexOf('let autoToolTurns = 0;'));
function harness(frames, stream = true) {
  let clock = 0, interval, cleared = 0;
  const phases = [], nodes = new Map();
  for (const [id, value] of Object.entries({ '#pmax':'', '#psys':'', '#cmodel':'', '#ptemp':'0.5', '#peffort':'' })) nodes.set(id, { value });
  nodes.set('#pstream', { checked: stream }); nodes.set('#pauto', { checked: false });
  nodes.set('#csend', {}); nodes.set('#cstop', {});
  const ctx = vm.createContext({
    preferences: { deadlineWarningSeconds:10 },
    performance: { now: () => clock }, Date, AbortController, TextEncoder, console,
    setInterval: fn => (interval = fn, 5), clearInterval: () => { cleared++; },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    $: selector => nodes.get(selector), conv: { messages: [] }, chatGeneration: 1, chatCtl: null,
    generationSettings: () => ({ sampling:{}, rounds:0, model:'auto' }), KONO_CONFIG: { models:{auto:'auto'} },
    msgEl: () => ({ querySelector: () => null }), thread: { append(){}, scrollTop:0, scrollHeight:0 },
    wireHistory: a => a, chatTokenBudget: () => 100, wsp: {runnerOk:false, open:false},
    chatRequest: async () => ({ headers: new Headers(), ok:true, json: async () => ({choices:[{message:{content:'buffered'},finish_reason:'stop'}]}) }),
    isHtmlResponse: () => false, nearBottom: () => false, paint(){}, saveConv(){}, updateModelHint(){},
    cleanErrorText: s => s, textOf: s => s || '', hasRawHttpHeaders: () => false, toast(){},
    WSP_TOUCH: /^fs_/, wspProbe(){}, answeredIds: () => new Set(), autoToolTurns:0,
    sse: async function* () { for (const frame of frames) { clock += 1000; yield frame; phases.push(ctx.conv.messages[0]._m.activity.phase); } },
  });
  vm.runInContext(code, ctx);
  return {ctx, phases, get cleared(){return cleared}, tick(){clock += 1000; interval?.();} };
}
test('activity distinguishes heartbeats, stalled progress, disconnected data and buffered mode', () => {
  const h = harness([]); const f = h.ctx.chatActivityText;
  assert.match(f({phase:'Running tool',started:0,progressAt:0,signalAt:19000},20000), /no progress update for 20s; connection receiving data/);
  assert.match(f({phase:'Running tool',started:0,progressAt:0,signalAt:0},20000), /no data or progress update for 20s/);
  assert.match(f({phase:'Waiting',started:0,progressAt:0,signalAt:0,buffered:true},20000), /buffered response; intermediate progress unavailable/);
  assert.doesNotMatch(f({phase:'Routing',started:0,progressAt:0,signalAt:0},1000), /no progress/);
});
test('activity follows actual tool and model stages, and detects incomplete streams', async () => {
  const status = k => ({data: JSON.stringify({kono:k, choices:[]}), comment:''});
  const h = harness([status({type:'activity',stage:'routing',trace_id:'abc'}), status({type:'activity',stage:'collecting_tool_call'}), status({type:'tool_round',stage:'running',round:1,tools:[{name:'calculate',status:'running'}]}), {data: JSON.stringify({choices:[{delta:{content:'partial'}}]}),comment:''}]);
  await h.ctx.complete();
  assert.deepEqual(h.phases, ['Routing to a model','Receiving model tool request','Running tool round 1: calculate','Receiving response']);
  assert.match(h.ctx.conv.messages[0]._m.error, /ended unexpectedly/);
  assert.equal(h.ctx.conv.messages[0].content, 'partial');
  assert.equal(h.ctx.conv.messages[0]._m.partial, true);
  assert.match(h.ctx.conv.messages[0]._m.error, /Excluded from future model context/);
  assert.equal(h.ctx.conv.messages[0]._m.trace, 'abc');
  assert.equal(h.cleared, 1);
});
test('completed stream succeeds and clears its timer', async () => {
  const h = harness([{data:JSON.stringify({choices:[{delta:{content:'done'},finish_reason:'stop'}]}),comment:''},{data:'[DONE]',comment:''}]);
  await h.ctx.complete(); assert.equal(h.ctx.conv.messages[0]._m.error, undefined); assert.equal(h.cleared,1);
});

test('partial assistant and related tool replies stay stored but are excluded from wire history', async () => {
  const source = await readFile('ui/chat-persistence.js', 'utf8');
  const start = source.indexOf('const isRouterStatusMsg =');
  const end = source.indexOf('// Concise, actionable headline', start);
  const history = new Function('wire','textOf', source.slice(start,end)+'; return wireHistory;')(m=>m,c=>c||'');
  const messages = [
    {role:'user', content:'question'},
    {role:'assistant', content:'incomplete code', _m:{partial:true}, tool_calls:[{id:'partial-call'}]},
    {role:'tool',tool_call_id:'partial-call',content:'do not replay'},
    {role:'user',content:'retry'},
    {role:'assistant',content:'complete answer'},
  ];
  assert.deepEqual(history(messages).map(m=>m.content), ['question','retry','complete answer']);
  assert.equal(messages.length,5);
});

test('deadline continuation retains unicode prefix and disables tools in resumed request', async () => {
  const h = harness([]);
  const requests = [];
  h.ctx.chatRequest = async (_url, options) => { requests.push(options.body); return {headers:new Headers(),ok:true}; };
  h.ctx.sse = async function* () {
    if (requests.length === 1) {
      yield {data:JSON.stringify({choices:[{delta:{content:'café 🌍'}}]}),comment:''};
      yield {data:JSON.stringify({error:{message:'Request deadline exceeded.',type:'timeout'}}),comment:''};
    } else {
      yield {data:JSON.stringify({choices:[{delta:{content:' suffix'},finish_reason:'stop'}]}),comment:''};
      yield {data:'[DONE]',comment:''};
    }
  };
  await h.ctx.complete();
  const m = h.ctx.conv.messages[0];
  assert.equal(m.content, 'café 🌍 suffix');
  assert.equal(m._m.resumeByteOffset, new TextEncoder().encode('café 🌍').length);
  assert.equal(m._m.error, undefined);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].kono_builder, false);
  assert.equal(requests[1].kono_tools, false);
  assert.equal(requests[1].messages.at(-2).content, 'café 🌍');
});

test('read-idle timeout ends the turn partial: no idle auto-continuation, no help text', async () => {
  const h=harness([]), requests=[];
  h.ctx.chatRequest=async(_url,options)=>{requests.push(options.body);return {headers:new Headers(),ok:true};};
  h.ctx.sse=async function*(){
    yield {data:JSON.stringify({choices:[{delta:{content:'prefix'}}]}),comment:''};
    yield {data:JSON.stringify({error:{message:'TIMEOUT_UPSTREAM_READ_IDLE: 30000ms'}}),comment:''};
  };
  await h.ctx.complete();
  assert.equal(requests.length,1, 'a read-idle error must not auto-continue');
  assert.equal(h.ctx.conv.messages[0].content,'prefix');
  assert.equal(h.ctx.conv.messages[0]._m.partial,true);
  assert.equal(h.ctx.conv.messages[0]._m.timeoutHelp, undefined, 'no dead-env-var help text is attached to a read-idle error');
});
test('read-idle after executed tools stays partial and is never retried', async () => {
  const status={type:'tool_round',stage:'completed',round:1,tools:[{name:'fs_write',ok:true}]};
  const h=harness([{data:JSON.stringify({kono:status,choices:[]}),comment:''},
    {data:JSON.stringify({choices:[{delta:{content:'partial'}}]}),comment:''},
    {data:JSON.stringify({error:{message:'TIMEOUT_UPSTREAM_READ_IDLE: 30000ms'}}),comment:''}]);
  let requests=0;h.ctx.chatRequest=async()=>{requests++;return {headers:new Headers(),ok:true};};
  await h.ctx.complete();assert.equal(requests,1);
  assert.equal(h.ctx.conv.messages[0]._m.partial,true);
  assert.equal(h.ctx.conv.messages[0]._m.timeoutHelp, undefined);
  assert.doesNotMatch(h.ctx.conv.messages[0]._m.error, /KONO_UPSTREAM_READ_IDLE_MS/);
});
test('deadline frames show liveness without resetting model progress',async()=>{
 const h=harness([{data:JSON.stringify({kono:{type:'deadlines',global_remaining_ms:40000,read_idle:null},choices:[]}),comment:''},{data:'[DONE]',comment:''}]);
 await h.ctx.complete();
 assert.equal(h.ctx.conv.messages[0]._m.activity.progressAt,0);
 assert.equal(h.ctx.conv.messages[0]._m.activity.deadlines.global_remaining_ms,40000);
});

test('F6: second cutoff during a resume surfaces instead of ending silently', async () => {
  // Resumed stream: leading resume frame (informational), partial text,
  // then ANOTHER resume frame (second cutoff) + [DONE]. streamInto must
  // return the run id so the caller's bounded resume loop acts, not null.
  const resume = seq => ({data: JSON.stringify({kono:{type:'resume',run_id:'run-1',seq,streamed_text_byte_offset:0},choices:[]}),comment:''});
  const frames = [resume(3),
    {data: JSON.stringify({choices:[{delta:{content:'more text'}}]}),comment:''},
    resume(4), {data:'[DONE]',comment:''}];
  const h = harness([]);
  h.ctx.sse = async function* () { for (const f of frames) yield f; };
  const k = {}, m = {content:''};
  const ctx = { epoch:1, t0:0, activity:{}, progress(){}, repaint(){},
    append(t){ m.content += t; }, signal:new AbortController().signal,
    streamSave:{at:0}, degradedHeader:null, k, m };
  const pending = await h.ctx.streamInto({}, false, ctx);
  assert.equal(pending, 'run-1', 'second resume frame must surface as pendingResume');
  assert.equal(m.content, 'more text');
  // Leading frame alone (normal resumed completion) still returns null.
  const h2 = harness([]);
  h2.ctx.sse = async function* () { yield resume(3);
    yield {data: JSON.stringify({choices:[{delta:{content:'done'},finish_reason:'stop'}]}),comment:''};
    yield {data:'[DONE]',comment:''}; };
  const m2 = {content:''};
  const pending2 = await h2.ctx.streamInto({}, false, {...ctx, k:{}, m:m2, append(t){ m2.content += t; }});
  assert.equal(pending2, null);
  assert.equal(m2.content, 'done');
});
