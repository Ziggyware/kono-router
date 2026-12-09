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
 const other=await executeTool('workflow_status',{run_id:out.run_id},{caps:{namespace:namespace+'other'}});assert(!other.ok,'namespace isolation');
});
