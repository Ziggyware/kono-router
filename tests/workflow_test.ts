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
