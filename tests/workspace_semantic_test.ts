import { executeTool, defaultAutoToolNames } from "../tools.ts";
function assert(v: unknown, m: string): asserts v { if (!v) throw new Error(m); }
Deno.test("workspace semantic tool resolves imports and isolates shadowed references", async () => {
  const caps = { namespace: `semantic-${crypto.randomUUID()}` };
  const call = (name: string, args: Record<string,unknown>) => executeTool(name, args, { caps });
  for (const [path,content] of [["src/dep.ts","export const value = 42;"],["src/main.ts",'import { value } from "./dep";\nfunction f(value: string) { return value; }\nconsole.log(value);']]) {
    const w=await call("fs_write",{path,content}); assert(w.ok,"workspace file written");
  }
  const r=await call("fs_semantic",{path:"src/main.ts",line:3,column:13});
  assert(r.ok, r.ok ? "" : r.error);
  const v=r.result as {type:string;workspace_sig:string;definitions:{path:string}[];references:{path:string;line:number}[]};
  assert(v.workspace_sig.length>0 && v.type.includes("value"),"type and snapshot returned");
  assert(v.definitions.some(d=>d.path==="src/dep.ts"),`import resolves: ${JSON.stringify(v.definitions)}`);
  assert(v.references.some(d=>d.path==="src/dep.ts") && !v.references.some(d=>d.path==="src/main.ts" && d.line===2),"references distinguish shadowed parameter");
  assert(defaultAutoToolNames().includes("fs_semantic"),"agent can discover tool");
  const missing=await executeTool("fs_semantic",{path:"src/main.ts",line:3,column:13},{caps:{namespace:caps.namespace+"-other"}});
  assert(!missing.ok,"namespace isolation");
  const out=await call("fs_semantic",{path:"src/main.ts",line:3,column:300}); assert(!out.ok,"invalid position rejected");
});
