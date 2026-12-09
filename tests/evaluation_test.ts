import { executeTool, getTool } from "../tools.ts";
function assert(v: unknown, msg: string): asserts v { if (!v) throw new Error(msg); }
Deno.test("evaluation compares multiple explicit checks without returning source", async () => {
  const res = await executeTool("eval_cases", {cases:[
    {name:"answer",actual:"private output: hello world",checks:[{op:"contains",expected:"hello"},{op:"not_contains",expected:"secret"}]},
    {name:"wrong",actual:"xyz",checks:[{op:"exact",expected:"abc"}]},
  ]});
  assert(res.ok, "tool executes");
  const r = res.result as {passed:number;failed:number;checks:number;results:Array<{passed:boolean}>;limitation:string};
  assert(r.passed===1 && r.failed===1 && r.checks===3 && !r.results[1].passed, "correct totals");
  assert(!JSON.stringify(r).includes("private output"), "source not echoed");
  assert(r.limitation.includes("not independently verified"), "scope boundary");
  assert(getTool("eval_cases"), "registered in tool plane");
});
Deno.test("evaluation rejects empty substring and bounded totals", async () => {
  const bad = await executeTool("eval_cases", {cases:[{name:"vacuous",actual:"a",checks:[{op:"contains",expected:""}]}]});
  assert(!bad.ok, "empty substring refused");
  const checks=Array.from({length:20},()=>({op:"exact",expected:"a"}));
  const oversized=await executeTool("eval_cases",{cases:Array.from({length:11},(_,i)=>({name:String(i),actual:"a",checks}))});
  assert(!oversized.ok, "total checks bounded");
});
