import { executeTool } from "../tools.ts";
import { recordSkillObservations } from "../toolbox/skills.ts";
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
});
