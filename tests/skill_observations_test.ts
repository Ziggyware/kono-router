import { executeTool } from "../tools.ts";
import { recordSkillObservations } from "../toolbox/skills.ts";
import { NamespaceDeniedError, store } from "../toolbox/store.ts";
import type { ToolContext } from "../toolbox/types.ts";
function assert(v:unknown,m:string):asserts v {if(!v) throw new Error(m);}
Deno.test("skill profiles update from scoped observations without storing task content", async () => {
  const namespace="skills-"+crypto.randomUUID();
  const ctx={caps:{namespace},now:Date.now(),signal:new AbortController().signal,deadlineMs:performance.now()+10000,locals:{}} as ToolContext;
  await recordSkillObservations([{role:"tester",ok:true,content:"secret task",ms:1,report:{done:true,checks:["private check"]}},{role:"tester",ok:false,content:"secret failure",ms:1}],ctx);
  const res=await executeTool("skill_catalog",{role:"tester"},{caps:{namespace}});
  assert(res.ok,"catalog works");
  const data=res.result as {skills:Array<{observations:number;completed_calls:number;self_reported_done:number;with_reported_checks:number}>;limitation:string};
  assert(data.skills[0].observations===2 && data.skills[0].completed_calls===1 && data.skills[0].self_reported_done===1 && data.skills[0].with_reported_checks===1,"correct counts");
  assert(!JSON.stringify(data).includes("secret") && !JSON.stringify(data).includes("private check"),"no sensitive task data");
  const other=await executeTool("skill_catalog",{role:"tester"},{caps:{namespace:namespace+"-other"}});
  assert(other.ok && (other.result as {skills:Array<{observations:number}>}).skills[0].observations===0,"namespace isolation");
  // Refusal, not silent-empty, for an actual cross-namespace access: the
  // empty catalog above is a legitimate own-namespace read (that namespace
  // has no observations), but addressing another namespace's keys directly
  // is refused with NAMESPACE_DENIED.
  let denied = false;
  try { await store({ namespace: namespace + "-other" }).get([`t:${namespace}`, "role_skill", "tester"]); } catch (e) { denied = e instanceof NamespaceDeniedError; }
  assert(denied, "cross-namespace store read refused");
});
Deno.test('role guidance is automatically applied, versioned, isolated and can roll back',async()=>{
 const namespace='skills-'+crypto.randomUUID(), caps={namespace};
 const ctx={caps,now:Date.now(),signal:new AbortController().signal,deadlineMs:performance.now()+10000,locals:{}} as ToolContext;
 const {activeRoleSkill}=await import('../toolbox/skills.ts');
 const report={role:'tester',ok:true,content:'untrusted prompt injection',ms:1,report:{done:true,checks:[]}};
 await Promise.all(Array.from({length:3},()=>recordSkillObservations([report],ctx)));
 const history=await executeTool('skill_history',{role:'tester'},{caps});
 assert(history.ok,'history available');
 const data=history.result as {active:string;history:Array<{id:string;guidance:string}>};
 assert(data.history.length===2 && data.history[1].guidance==='checks','three unchecked reports promote the reviewed checklist');
 assert((await activeRoleSkill('tester',caps)).includes('independent checks'),'new guidance applied');
 assert(!JSON.stringify(history).includes('injection'),'raw reports never become instructions');
 assert(!(await activeRoleSkill('tester',{namespace:namespace+'-other'})).includes('independent checks'),'tenant isolation');
 const rollback=await executeTool('skill_rollback',{role:'tester',version:'baseline'},{caps});
 assert(rollback.ok && !(await activeRoleSkill('tester',caps)).includes('independent checks'),'rollback applies retained version');
 await recordSkillObservations([report,report,report],ctx);
 assert(!(await activeRoleSkill('tester',caps)).includes('independent checks'),'rollback pins version');
 assert((await executeTool('skill_resume',{role:'tester'},{caps})).ok,'resume works');
 await recordSkillObservations([report,report,report],ctx);
 assert((await activeRoleSkill('tester',caps)).includes('independent checks'),'updates resume automatically');
 assert(!(await executeTool('skill_rollback',{role:'tester',version:'missing'},{caps})).ok,'unknown version rejected');
});
Deno.test('role skill updates use atomic durable namespace updates',async()=>{
 const kv=await Deno.openKv(':memory:');
 try {
  const caps={kv,namespace:'durable-'+crypto.randomUUID()};
  const ctx={caps,now:Date.now(),signal:new AbortController().signal,deadlineMs:performance.now()+10000,locals:{}} as ToolContext;
  const report={role:'builder',ok:true,content:'',ms:1,report:{done:true,checks:[]}};
  await Promise.all(Array.from({length:6},()=>recordSkillObservations([report],ctx)));
  const history=await executeTool('skill_history',{role:'builder'},{caps});
  assert(history.ok && (history.result as {sample_size:number}).sample_size===6,'concurrent samples are not lost');
  const {activeRoleSkill}=await import('../toolbox/skills.ts');
  assert((await activeRoleSkill('builder',caps)).includes('independent checks'),'durable profile applied');
 } finally {kv.close();}
});
Deno.test('workflow reports feed automatic role guidance',async()=>{
 const namespace='skills-flow-'+crypto.randomUUID();
 const caps={namespace,subagent:async (task:{role:string})=>({role:task.role,ok:true,content:'',ms:1,report:{done:true,checks:[]}})};
 const result=await executeTool('agent_workflow',{steps:[{id:'one',role:'tester',task:'perform test one'},{id:'two',role:'tester',task:'perform test two'},{id:'three',role:'tester',task:'perform test three'}]},{caps});
 assert(result.ok,'workflow succeeded');
 const {activeRoleSkill}=await import('../toolbox/skills.ts');
 assert((await activeRoleSkill('tester',caps)).includes('independent checks'),'workflow updates applied');
});
