import { executeTool, getTool, isStatefulTool } from "../tools.ts";
import { store } from "../toolbox/store.ts";
import type { SubagentResult, SubagentTask } from "../toolbox/types.ts";
function assert(v:unknown,m:string):asserts v {if(!v) throw new Error(m);}
const step=(id:string,depends_on:string[]=[])=>({id,role:"tester",task:`Perform assigned task ${id}`,depends_on});
const success=(t:SubagentTask):SubagentResult=>({role:t.role,ok:true,content:"private raw report",ms:1,report:{done:true,files:["src/main.ts"],checks:["passed"]}});
const value=(r:Awaited<ReturnType<typeof executeTool>>):any=>{assert(r.ok,JSON.stringify(r));return r.result;};

Deno.test("durable workflow persists across KV reopen, executes dependencies and never repeats completed steps",async()=>{
 const dir=await Deno.makeTempDir(), path=dir+"/data.sqlite", namespace=crypto.randomUUID(); let kv=await Deno.openKv(path);
 try {
  const original={kv,namespace};
  const created=value(await executeTool("durable_workflow_create",{steps:[step("later",["first"]),step("first")]},{caps:original}));
  const id=created.run.id; assert(created.run.steps.every((s:any)=>s.state==="pending"),"initial state");
  kv.close(); kv=await Deno.openKv(path);
  const calls:string[]=[];const caps={kv,namespace,subagent:async(t:SubagentTask)=>{calls.push(t.task);return success(t)}};
  const done=value(await executeTool("durable_workflow_continue",{run_id:id},{caps}));
  assert(done.run.steps.every((s:any)=>s.state==="done") && !done.run.owner_active_or_uncertain,"completed and released");
  assert(calls.length===2 && calls[0].includes("first") && calls[1].includes("later") && calls[1].includes("Untrusted") && calls[1].includes("src/main.ts"),"dependency summary and order");
  await executeTool("durable_workflow_continue",{run_id:id},{caps});assert(calls.length===2,"completed work never reruns");
  const status=value(await executeTool("durable_workflow_status",{run_id:id},{caps}));
  assert(!JSON.stringify(status).includes("Perform assigned") && !JSON.stringify(status).includes("private raw report"),"task and raw content not in status");
  const isolated=await executeTool("durable_workflow_status",{run_id:id},{caps:{kv,namespace:namespace+"other"}}); assert(!isolated.ok && (isolated as {code?:string}).code==="NAMESPACE_DENIED","tenant isolated by refusal, not silent empty");
  const listed=value(await executeTool("durable_workflow_list",{}, {caps}));assert(listed.runs.some((r:any)=>r.id===id),"discoverable");
  assert(!(await executeTool("durable_workflow_delete",{run_id:id},{caps})).ok,"deletion requires admin");
  assert((await executeTool("durable_workflow_delete",{run_id:id},{caps,admin:true})).ok,"delete works");
  assert(!(await executeTool("durable_workflow_status",{run_id:id},{caps})).ok,"deletion removes plan");
 } finally {kv.close();await Deno.remove(dir,{recursive:true});}
});

Deno.test("ambiguous step requires explicit admin reconciliation before retry",async()=>{
 const kv=await Deno.openKv(":memory:"), namespace=crypto.randomUUID();
 try {
  let calls=0; const caps={kv,namespace,subagent:async(t:SubagentTask)=>{calls++; if(calls===1)throw new Error("connection lost");return success(t)}};
  const id=value(await executeTool("durable_workflow_create",{steps:[step("a"),step("b",["a"])]},{caps})).run.id;
  const first=await executeTool("durable_workflow_continue",{run_id:id},{caps});assert(!first.ok && /ambiguously/.test(first.error),"ambiguous error reported");
  const status=value(await executeTool("durable_workflow_status",{run_id:id},{caps}));
  assert(status.run.owner_active_or_uncertain && status.run.steps[0].state==="running", "claim remains");
  assert(!(await executeTool("durable_workflow_continue",{run_id:id},{caps})).ok && calls===1,"no silent retry");
  const args={run_id:id,step_id:"a",resolution:"retry",confirm_runner_stopped:true,note:"Checked runner and workspace"};
  assert(!(await executeTool("durable_workflow_reconcile",args,{caps})).ok,"admin required");
  assert((await executeTool("durable_workflow_reconcile",args,{caps,admin:true})).ok,"explicit reconciliation");
  const done=value(await executeTool("durable_workflow_continue",{run_id:id},{caps}));
  assert(done.run.steps.every((s:any)=>s.state==="done") && Number(calls)===3 && done.run.steps[0].attempts===2,"retry then dependent");
 } finally {kv.close();}
});

Deno.test("concurrent continue and stale runner cannot overwrite reconciliation",async()=>{
 const kv=await Deno.openKv(":memory:"), namespace=crypto.randomUUID();
 try {
  let ready!:()=>void,release!:(v:SubagentResult)=>void;const started=new Promise<void>(r=>ready=r);
  const caps={kv,namespace,subagent:(t:SubagentTask)=>new Promise<SubagentResult>(r=>{release=r;ready();})};
  const id=value(await executeTool("durable_workflow_create",{steps:[step("a")]},{caps})).run.id;
  const pending=executeTool("durable_workflow_continue",{run_id:id},{caps});await started;
  assert(!(await executeTool("durable_workflow_continue",{run_id:id},{caps})).ok,"concurrent claim refused");
  assert(!(await executeTool("durable_workflow_delete",{run_id:id},{caps,admin:true})).ok,"active plan cannot be deleted");
  const args={run_id:id,step_id:"a",resolution:"failed",confirm_runner_stopped:true,note:"operator judged stopped"};
  assert((await executeTool("durable_workflow_reconcile",args,{caps,admin:true})).ok,"admin can reconcile with explicit acknowledgement");
  release(success({role:"tester",task:"test task"}));const old=await pending;assert(!old.ok && /ownership changed/.test(old.error),"stale result fenced");
  const status=value(await executeTool("durable_workflow_status",{run_id:id},{caps}));assert(status.run.steps[0].state==="failed","stale runner did not overwrite");
 } finally {kv.close();}
});

Deno.test("failed branches block descendants and leave independent work runnable",async()=>{
 const kv=await Deno.openKv(":memory:"),namespace=crypto.randomUUID();
 try {
  const seen:string[]=[];const caps={kv,namespace,subagent:async(t:SubagentTask)=>{seen.push(t.task);return t.task.endsWith("bad")?{...success(t),ok:false}:success(t)}};
  const id=value(await executeTool("durable_workflow_create",{steps:[step("grand",["child"]),step("child",["bad"]),step("bad"),step("ok")]},{caps})).run.id;
  const result=value(await executeTool("durable_workflow_continue",{run_id:id},{caps}));
  const states=Object.fromEntries(result.run.steps.map((s:any)=>[s.id,s.state]));
  assert(states.bad==="failed"&&states.child==="blocked"&&states.grand==="blocked"&&states.ok==="done"&&seen.length===2,"failure propagation");
 } finally {kv.close();}
});

Deno.test("plans require KV and valid bounded graphs before persistence",async()=>{
 assert(!(await executeTool("durable_workflow_create",{steps:[step("a")]},{})).ok,"no in-memory false durability");
 const kv=await Deno.openKv(":memory:"),namespace=crypto.randomUUID();try {
  const caps={kv,namespace};
  assert(!(await executeTool("durable_workflow_create",{steps:[step("a",["b"]),step("b",["a"])]},{caps})).ok,"cycles rejected");
  assert((await store(caps).list(["durable_workflow"])).length===0,"invalid plan not saved");
  for(const name of ["durable_workflow_create","durable_workflow_continue","durable_workflow_status","durable_workflow_delete"]) assert(getTool(name) && isStatefulTool(name),`registered and stateful: ${name}`);
 } finally {kv.close();}
});

Deno.test("cancellation during an agent call preserves an uncertain claim",async()=>{
 const kv=await Deno.openKv(":memory:"),namespace=crypto.randomUUID(),controller=new AbortController();
 try {
  let started!:()=>void;const ready=new Promise<void>(r=>started=r);
  const caps={kv,namespace,subagent:async(_t:SubagentTask,signal:AbortSignal)=>{
   started();await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));return success({role:"tester",task:"test task"});
  }};
  const id=value(await executeTool("durable_workflow_create",{steps:[step("a")]},{caps})).run.id;
  const tool=getTool("durable_workflow_continue")!;
  const running=Promise.resolve(tool.run({run_id:id},{caps,signal:controller.signal,deadlineMs:performance.now()+10000,now:Date.now(),locals:{}}));
  await ready;controller.abort();let failed=false;try{await running}catch{failed=true}assert(failed,"cancellation does not report success");
  const state=value(await executeTool("durable_workflow_status",{run_id:id},{caps})).run;
  assert(state.owner_active_or_uncertain && state.steps[0].state==="running", "ambiguous work remains claimed");
 } finally {kv.close();}
});

Deno.test("storage outage prevents launching a step",async()=>{
 const kv=await Deno.openKv(":memory:"),namespace=crypto.randomUUID();
 let calls=0;const caps={kv,namespace,subagent:async(t:SubagentTask)=>{calls++;return success(t)}};
 const id=value(await executeTool("durable_workflow_create",{steps:[step("a")]},{caps})).run.id;
 kv.close();const r=await executeTool("durable_workflow_continue",{run_id:id},{caps});
 assert(!r.ok && calls===0,"no agent launched without durable claim");
});

Deno.test("an interrupted claim remains uncertain after KV restart until reconciled",async()=>{
 const dir=await Deno.makeTempDir(),path=dir+"/journal.sqlite",namespace=crypto.randomUUID();let kv=await Deno.openKv(path);
 try {
  const failing={kv,namespace,subagent:async(_t:SubagentTask):Promise<SubagentResult>=>{throw new Error("lost response")}};
  const id=value(await executeTool("durable_workflow_create",{steps:[step("a")]},{caps:failing})).run.id;
  assert(!(await executeTool("durable_workflow_continue",{run_id:id},{caps:failing})).ok,"first run interrupted");
  kv.close();kv=await Deno.openKv(path);let calls=0;
  const caps={kv,namespace,subagent:async(t:SubagentTask)=>{calls++;return success(t)}};
  const before=value(await executeTool("durable_workflow_status",{run_id:id},{caps}));assert(before.run.steps[0].state==="running","claim survives reopen");
  assert(!(await executeTool("durable_workflow_continue",{run_id:id},{caps})).ok && calls===0,"no retry after restart");
  const args={run_id:id,step_id:"a",resolution:"retry",confirm_runner_stopped:true,note:"Old runner stopped and effects inspected"};
  assert((await executeTool("durable_workflow_reconcile",args,{caps,admin:true})).ok,"claim reconciled");
  assert((await executeTool("durable_workflow_continue",{run_id:id},{caps})).ok && Number(calls)===1,"explicit retry resumes");
 } finally {kv.close();await Deno.remove(dir,{recursive:true});}
});

Deno.test("oversized multibyte plans are refused before being written",async()=>{
 const kv=await Deno.openKv(":memory:"),namespace=crypto.randomUUID();try{
  const caps={kv,namespace};const steps=Array.from({length:5},(_,i)=>({id:`s${i}`,role:"builder",task:"😀".repeat(1900)}));
  const result=await executeTool("durable_workflow_create",{steps},{caps});
  assert(!result.ok && /32 KB/.test(result.error),"byte limit enforced");
  assert((await store(caps).list(["durable_workflow"])).length===0,"no plan written");
 }finally{kv.close();}
});

Deno.test("deletion can finish after an earlier tombstone write",async()=>{
 const kv=await Deno.openKv(":memory:"),namespace=crypto.randomUUID();try {
  const caps={kv,namespace}; const id=value(await executeTool("durable_workflow_create",{steps:[step("a")]},{caps})).run.id;
  await store(caps).put(["durable_workflow",id],{version:0,id,created:Date.now(),updated:Date.now(),owner:null,steps:[]});
  assert((await executeTool("durable_workflow_delete",{run_id:id},{caps,admin:true})).ok,"retry removes tombstone");
  assert(await store(caps).get(["durable_workflow",id])===null,"nothing retained");
 }finally{kv.close();}
});
