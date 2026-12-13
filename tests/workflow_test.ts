import { executeTool, defaultAutoToolNames, isStatefulTool } from "../tools.ts";
import type { SubagentTask, SubagentResult } from "../toolbox/types.ts";
function assert(x:unknown, message:string): asserts x { if (!x) throw new Error(message); }
const step = (id:string, deps:string[] = []) => ({id,role:"tester",task:`Perform test task ${id}`,depends_on:deps});
const good = (task:SubagentTask):SubagentResult => ({role:task.role,ok:true,content:"",ms:1,report:{done:true}});
Deno.test("workflow validates graph before starting any agent", async () => {
  let calls=0;
  const caps={subagent:async (task:SubagentTask) => { calls++; return good(task); }};
  for (const steps of [[step("a",["b"]),step("b",["a"])],[step("a",["missing"])],[step("a"),step("a")]]) {
    const r=await executeTool("agent_workflow",{steps},{caps});
    assert(!r.ok,"invalid graph rejected");
  }
  assert(calls===0,"no side effects before graph validation");
  assert(defaultAutoToolNames().includes("agent_workflow") && isStatefulTool("agent_workflow"),"available and stateful");
});
Deno.test("workflow runs bounded parallel waves, blocks descendants and preserves independent branches", async () => {
  const starts:string[]=[]; const ends:string[]=[]; let active=0, max=0;
  const caps={subagent:async (task:SubagentTask):Promise<SubagentResult> => {
    const id=task.task.split(" ").at(-1)!;
    starts.push(id); active++; max=Math.max(max,active);
    if (id === "dependent") assert(ends.includes("root"),"dependent starts after prerequisite");
    await new Promise((resolve)=>setTimeout(resolve, 5));
    active--; ends.push(id);
    if(id === "fail") return {...good(task),report:{done:false}};
    return good(task);
  }};
  const steps=[step("deep",["blocked"]),step("blocked",["fail"]),step("dependent",["root"]),step("root"),step("fail"),step("independent"),step("extra"),step("extra2")];
  const r=await executeTool("agent_workflow",{steps},{caps});
  assert(r.ok,"workflow returned");
  const result=r.result as {ok:boolean;steps:{id:string;status:string}[]};
  const statuses=Object.fromEntries(result.steps.map(s=>[s.id,s.status]));
  assert(!result.ok && statuses.fail==="failed" && statuses.blocked==="blocked" && statuses.deep==="blocked" && statuses.dependent==="done" && statuses.independent==="done","failure propagation");
  assert(!starts.includes("blocked") && !starts.includes("deep") && max===4,"concurrency and blocked steps");
});
Deno.test("workflow respects parent cancellation before scheduling more work", async () => {
  const controller=new AbortController(); let calls=0;
  const caps={subagent:async (task:SubagentTask) => { calls++; controller.abort(); return good(task); }};
  const r=await executeTool("agent_workflow",{steps:[step("a"),step("b",["a"])]},{caps,signal:controller.signal});
  assert(!r.ok && calls===1,"cancellation stops dependent execution");
  const nested=await executeTool("agent_workflow",{steps:[step("a")]},{});
  assert(!nested.ok && /cannot start workflows/.test(nested.error),"no nesting");
});
Deno.test('workflow passes only bounded direct dependency reports as untrusted context',async()=>{
 let dependent='';
 const caps={namespace:'workflow-summary-'+crypto.randomUUID(),subagent:async(task:SubagentTask):Promise<SubagentResult>=>{
  if(task.task.startsWith('Perform test task root')) return {...good(task),content:'PRIVATE RAW REPORT',report:{done:true,files:['src/a.ts'],checks:['test passed'],open:['follow up']}};
  dependent=task.task;return good(task);
 }};
 const r=await executeTool('agent_workflow',{steps:[step('root'),step('child',['root'])]},{caps});
 assert(r.ok,'workflow ran');
 assert(dependent.includes('untrusted') || dependent.includes('Untrusted'),'context is identified as untrusted');
 assert(dependent.includes('src/a.ts') && dependent.includes('test passed'),'direct summary forwarded');
 assert(!dependent.includes('PRIVATE RAW REPORT'),'full agent content not forwarded');
});
Deno.test('workflow records bounded status without task or report text and isolates tenants',async()=>{
 const namespace='workflow-log-'+crypto.randomUUID(),caps={namespace,subagent:async(task:SubagentTask)=>({...good(task),content:'secret report',report:{done:true,checks:['secret check']}})};
 const r=await executeTool('agent_workflow',{steps:[{id:'step',role:'tester',task:'secret assignment here'}]},{caps});
 assert(r.ok,'workflow succeeds');const out=r.result as {run_id:string;recorded:boolean};assert(out.recorded,'record persisted');
 const state=await executeTool('workflow_status',{run_id:out.run_id},{caps});assert(state.ok,'status available');
 assert(!JSON.stringify(state.result).includes('secret'),'sensitive task and reports omitted');
 assert(JSON.stringify(state.result).includes('"status":"done"'),'done status persisted');
 const other=await executeTool('workflow_status',{run_id:out.run_id},{caps:{namespace:namespace+'other'}});assert(!other.ok && (other as {code?:string}).code==='NAMESPACE_DENIED','namespace isolation is a refusal, not a silent empty result');
});

Deno.test('workflow records running steps before execution and updates waves without exposing tasks', async () => {
  const namespace = 'workflow-progress-' + crypto.randomUUID();
  let release!: () => void, started!: (id: string) => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const first = new Promise<string>(resolve => { started = resolve; });
  const caps = { namespace, subagent: async (task:SubagentTask) => { await barrier; return good(task); } };
  const pending = executeTool('agent_workflow', { steps: [step('a'), step('b', ['a'])] }, { caps, event: (name, attrs) => { if (name === 'agent_workflow' && attrs?.phase === 'start') started(String(attrs.run_id)); } });
  const id = await first;
  let state: any;
  for (let i = 0; i < 100; i++) {
    const r = await executeTool('workflow_status', { run_id: id }, { caps });
    assert(r.ok, 'status read succeeds'); state = r.result;
    if (state.run.steps[0].status === 'running') break;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert(state.freshness === 'recent' && state.run.steps[0].status === 'running' && state.run.steps[1].status === 'pending', 'running wave visible before agent finishes');
  assert(!JSON.stringify(state).includes('Perform test task'), 'no task text stored');
  release(); const done = await pending; assert(done.ok, 'run completed');
  const final = await executeTool('workflow_status', { run_id: id }, { caps });
  assert(final.ok && (final.result as any).freshness === 'terminal' && (final.result as any).run.steps.every((s:any)=>s.status==='done'), 'terminal snapshot');
});

Deno.test('workflow status flags uncertain old or invalid timestamps without mutating records', async () => {
  const { store } = await import('../toolbox/store.ts');
  const caps = {namespace:'workflow-stale-' + crypto.randomUUID()}, s = store(caps);
  const id = crypto.randomUUID(), key = ['workflow_run', id];
  for (const [updated, expected] of [[Date.now()-400_000,'possibly_stale'],[Date.now()+120_000,'unknown'],[null,'unknown'],[Date.now(),'recent']] as const) {
    await s.put(key,{id,status:'running',updated,steps:[]});
    const r = await executeTool('workflow_status',{run_id:id},{caps});
    assert(r.ok && (r.result as any).freshness === expected, `freshness ${expected}`);
    const raw = await s.get<any>(key); assert(raw.status === 'running' && raw.updated === updated, 'status lookup does not change state or retry');
  }
});

Deno.test('cancellation during a final wave persists cancellation instead of a successful run', async () => {
  const { getTool } = await import('../tools.ts');
  const { store } = await import('../toolbox/store.ts');
  const controller = new AbortController(); let id = '';
  const caps = { namespace:'workflow-cancel-' + crypto.randomUUID(), subagent:async (task:SubagentTask)=>{ controller.abort(new Error('stop')); return good(task); } };
  const tool = getTool('agent_workflow')!;
  try { await tool.run({steps:[step('one')]},{caps,signal:controller.signal,deadlineMs:performance.now()+10000,now:Date.now(),locals:{},event:(name,attrs)=>{if(name==='agent_workflow' && attrs?.phase==='start') id=String(attrs.run_id);}}); throw new Error('expected cancellation'); } catch(e) { assert((e as Error).message === 'stop','cancellation propagated'); }
  const record = await store(caps).get<any>(['workflow_run', id]);
  assert(record?.status === 'cancelled', 'cancelled snapshot retained');
});

Deno.test('workflow reports a storage failure without claiming its status was saved', async () => {
  let notified = false;
  const caps = { namespace:'workflow-storage-' + crypto.randomUUID(), kv: { set: () => Promise.reject(new Error('storage unavailable')) } as unknown as Deno.Kv, subagent: async (task:SubagentTask) => good(task) };
  const r = await executeTool('agent_workflow', { steps:[step('a')] }, { caps, event: (name) => { if (name === 'agent_workflow.recording') notified = true; } });
  assert(r.ok && (r.result as any).recorded === false && notified, 'storage failure is disclosed and execution is not mislabeled durable');
});
