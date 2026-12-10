import { operationalNumber } from "../engine/operational-settings.ts";
import type { Json, ToolSpec } from "./types.ts";

/** Explicit assertions over supplied outputs; never executes user code or a model. */
export const evaluationTools: ToolSpec[] = [{
  name: "eval_cases",
  kind: "data",
  deterministic: true,
  description: "Evaluate supplied text outputs against bounded explicit checks (exact, contains, not_contains, starts_with). Does not run models or prove correctness; a pass only means the supplied assertions matched. No regex or code execution.",
  parameters: {
    type: "object", required: ["cases"], additionalProperties: false,
    properties: {
      cases: {
        type: "array", minItems: 1, maxItems: 50,
        items: { type: "object", required: ["name", "actual", "checks"], additionalProperties: false, properties: {
          name: { type: "string", minLength: 1, maxLength: 120 },
          actual: { type: "string", maxLength: 16000 },
          checks: { type: "array", minItems: 1, maxItems: 20, items: {
            type: "object", required: ["op", "expected"], additionalProperties: false,
            properties: { op: { type: "string", enum: ["exact", "contains", "not_contains", "starts_with"] }, expected: { type: "string", maxLength: 4000 } },
          } },
        } },
      },
    },
  },
  run: (args: Json) => {
    const cases = args.cases;
    if (!Array.isArray(cases) || cases.length < 1 || cases.length > 50) throw new Error("Provide 1–50 evaluation cases");
    let totalChars = 0, totalChecks = 0;
    const results = cases.map((value, index) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid case ${index + 1}`);
      const row = value as Json;
      if (typeof row.name !== "string" || !row.name.trim() || row.name.length > 120 || typeof row.actual !== "string" || row.actual.length > 16000 || !Array.isArray(row.checks) || row.checks.length < 1 || row.checks.length > 20) throw new Error(`Invalid case ${index + 1}`);
      totalChars += row.actual.length;
      const checks = row.checks.map((value, checkIndex) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid check ${checkIndex + 1} in case ${index + 1}`);
        const check = value as Json;
        if (typeof check.expected !== "string" || check.expected.length > 4000 || !["exact", "contains", "not_contains", "starts_with"].includes(String(check.op))) throw new Error(`Invalid check ${checkIndex + 1} in case ${index + 1}`);
        if (check.op !== "exact" && !check.expected) throw new Error(`Empty expected text is only valid for exact checks`);
        totalChars += check.expected.length;
        if (++totalChecks > 200 || totalChars > 200000) throw new Error("Evaluation exceeds the total input budget");
        const actual = row.actual as string, expected = check.expected;
        const passed = check.op === "exact" ? actual === expected : check.op === "contains" ? actual.includes(expected) : check.op === "not_contains" ? !actual.includes(expected) : actual.startsWith(expected);
        return { index: checkIndex + 1, op: check.op, passed };
      });
      return { name: row.name, passed: checks.every((c) => c.passed), checks };
    });
    const passed = results.filter((r) => r.passed).length;
    return { cases: results.length, passed, failed: results.length - passed, checks: totalChecks, results, limitation: "Checks cover only the supplied expectations; outputs were not independently verified." };
  },
}];

// Runs reviewer agents in the caller's shared workspace, then grades their
// returned text with the same explicit assertions as eval_cases. This is not a
// sandbox or a factuality judge: even read-oriented tools can have side effects.
evaluationTools.push({
  name: 'eval_agents', kind: 'data', timeoutMs: 900_000,
  description: 'Run up to five reviewer subagents on supplied tasks and check their returned text against explicit assertions. Uses the shared workspace and reviewer tools, which may have side effects. Assertions do not prove correctness; not sandboxed.',
  parameters: {type:'object',required:['cases'],additionalProperties:false,properties:{
    cases:{type:'array',minItems:1,maxItems:5,items:{type:'object',required:['name','task','checks'],additionalProperties:false,properties:{
      name:{type:'string',minLength:1,maxLength:120},task:{type:'string',minLength:8,maxLength:4000},model:{type:'string',minLength:1,maxLength:120},
      checks:{type:'array',minItems:1,maxItems:20,items:{type:'object',required:['op','expected'],additionalProperties:false,properties:{op:{type:'string',enum:['exact','contains','not_contains','starts_with']},expected:{type:'string',maxLength:4000}}}},
    }}},
  }},
  run: async (args,ctx) => {
    if (!ctx.caps?.subagent) throw new Error('Agent evaluation requires a subagent runner');
    if (!Array.isArray(args.cases) || !args.cases.length || args.cases.length > 5) throw new Error('Provide 1–5 agent evaluation cases');
    const cases = args.cases.map((value,index) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid case ${index+1}`);
      const row=value as Json;
      if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 120 || typeof row.task !== 'string' || row.task.trim().length < 8 || row.task.length > 4000 || (row.model !== undefined && (typeof row.model !== 'string' || !row.model || row.model.length > 120))) throw new Error(`Invalid case ${index+1}`);
      return {name:row.name,task:row.task,checks:row.checks,model:row.model as string | undefined};
    });
    // Validate every assertion before starting any agent or causing side effects.
    await evaluationTools[0].run({cases:cases.map(c=>({name:c.name,actual:'',checks:c.checks}))},ctx);
    const results:Array<{name:string;passed:boolean;execution_ok:boolean;checks:unknown[]}> = [];
    for (const row of cases) {
      if(ctx.signal.aborted) throw ctx.signal.reason ?? new Error('Evaluation cancelled');
      const timeoutMs=Math.max(1,Math.min(operationalNumber("KONO_EVALUATION_CASE_MS"),Math.floor(ctx.deadlineMs-performance.now())));
      try {
        const result=await ctx.caps.subagent({role:'reviewer',task:row.task,...(row.model?{model:row.model}:{}),timeoutMs},AbortSignal.any([ctx.signal,AbortSignal.timeout(timeoutMs)]));
        if (typeof result.content !== 'string' || result.content.length > 16000) throw new Error('Agent output missing or over evaluation limit');
        const actual=result.content;
        const graded=await evaluationTools[0].run({cases:[{name:row.name,actual,checks:row.checks}]},ctx) as {results:Array<{passed:boolean;checks:unknown[]}>};
        results.push({name:row.name,passed:result.ok === true && graded.results[0].passed,execution_ok:result.ok === true,checks:graded.results[0].checks});
      } catch(error) {
        if(ctx.signal.aborted) throw ctx.signal.reason ?? error;
        results.push({name:row.name,passed:false,execution_ok:false,checks:[]});
      }
    }
    const passed=results.filter(r=>r.passed).length;
    return {cases:results.length,passed,failed:results.length-passed,results,limitation:'Reviewer agents run in the shared workspace with their normal tools. Checks match returned text only; this is not sandboxing, independent factual verification, or proof of correctness.'};
  },
});
