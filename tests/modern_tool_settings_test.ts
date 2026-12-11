import { executeTool, getTool, resolveTool, toToolSpecs } from '../tools.ts';
import { runtimeSettingsSnapshot, updateRuntimeSettings } from '../engine/runtime-settings.ts';
import { operationalNumber } from '../engine/operational-settings.ts';
import { effectiveToolParameters } from '../engine/tool-settings.ts';
import { toolRoundDisplay } from '../routes/chat/tool-display.ts';
function assert(ok: unknown, message='assertion failed'): asserts ok { if (!ok) throw new Error(message); }
const caps = { namespace: 'modern-' + crypto.randomUUID() };
async function run(name: string, args: unknown) {
  const result = await executeTool(name, args, {caps, maxResultBytes:1048576});
  if (!result.ok) throw new Error(`${name}: ${result.error}`);
  return result.result as Record<string, any>;
}
const update = (values: Record<string, number | null>) => updateRuntimeSettings({revision:runtimeSettingsSnapshot().revision, values});
Deno.test('byte pages preserve binary/unicode bytes, hash continuation and EOF', async () => {
  const content = '\ufeffa🌍café\n'.repeat(6000);
  const written = await run('fs_write', {path:'large.txt',content});
  const expected = new TextEncoder().encode(content);
  const pages: Uint8Array[] = [];
  let offset = 0;
  do {
    const page = await run('fs_read', {path:'large.txt',byte_offset:offset,byte_length:32767,encoding:'base64',expect_sha256:written.sha256});
    assert(page.start_byte === offset && page.end_byte - offset === page.range_bytes);
    const bytes = Uint8Array.from(atob(page.content), (c) => c.charCodeAt(0));
    pages.push(bytes); offset = page.next_byte_offset;
  } while (offset !== null);
  const result = new Uint8Array(pages.reduce((n,p)=>n+p.length,0)); let at=0;
  for (const page of pages) {result.set(page,at);at+=page.length;}
  assert(result.length === expected.length && result.every((b,i)=>b===expected[i]), 'byte pages must reconstruct exactly');
  const split = await run('fs_read', {path:'large.txt',byte_offset:5,byte_length:1});
  assert(split.encoding === 'base64', 'partial UTF-8 must not become replacement characters');
  const eof = await run('fs_read', {path:'large.txt',byte_offset:expected.length+100});
  assert(eof.content === '' && eof.next_byte_offset === null && eof.range_bytes === 0);
  await run('fs_write',{path:'large.txt',content:'changed'});
  assert(!(await executeTool('fs_read',{path:'large.txt',byte_offset:0,expect_sha256:written.sha256},{caps})).ok);
});
Deno.test('write previews, syntax-safe writes, no-op writes and append alias preserve files', async () => {
  const before = await run('fs_write',{path:'file.js',content:'const n = 1;\n',expect_sha256:'new'});
  const preview = await run('fs_write',{path:'file.js',content:'const n = 2;\n',dry_run:true,expect_sha256:before.sha256});
  assert(preview.dry_run && preview.changed && preview.diff);
  assert((await run('fs_read',{path:'file.js'})).sha256 === before.sha256);
  assert(!(await executeTool('fs_write',{path:'file.js',content:'const = ;',syntax_safe:true},{caps})).ok);
  const identical = await run('fs_write',{path:'file.js',content:'const n = 1;\n'});
  assert(identical.changed === false && identical.sha256 === before.sha256);
  await run('append_file',{path:'file.js',content:'// appended\n'});
  assert((await run('fs_read',{path:'file.js'})).content === 'const n = 1;\n// appended\n');
  assert(!(await executeTool('fs_patch',{path:'file.js',edits:[{old:'n',new:'x'}],patch:'@@ -1 +1 @@\n-const n = 1;\n+const x = 1;'},{caps})).ok);
});
Deno.test('aliases expose one canonical schema and update reuses patch implementation', () => {
  assert(resolveTool('fs_update').tool === getTool('fs_patch'));
  for (const flavor of ['openai','openai-strict','anthropic','gemini'] as const) {
    const specs = toToolSpecs({names:['fs_patch','fs_update','update_file','apply_patch'],flavor}) as any[];
    assert((flavor==='gemini' ? specs[0].functionDeclarations.length : specs.length) === 1);
  }
});
Deno.test('tool argument time defaults and ceilings are live, validated atomically and projected', () => {
  const key='KONO_TOOL_APP_DEBUG_WAIT_MS_DEFAULT', max='KONO_TOOL_APP_DEBUG_WAIT_MS_MAXIMUM';
  try {
    update({[key]:123,[max]:500});
    const parameters=effectiveToolParameters(getTool('app_debug')!) as any;
    assert(parameters.properties.wait_ms.default === 123 && parameters.properties.wait_ms.maximum === 500);
    const specs=toToolSpecs({names:['app_debug']}) as any[];
    assert(specs[0].function.parameters.properties.wait_ms.default===123);
    let failed=false;try {update({[key]:501,[max]:500});} catch {failed=true;}
    assert(failed && operationalNumber(key)===123);
  } finally {update({[key]:null,[max]:null});}
});
Deno.test('tool output visibility and per-round budgets change live without mutating model results', () => {
  const a='KONO_CHAT_TOOL_RESULT_CHARS', b='KONO_CHAT_TOOL_ROUND_CHARS';
  const outcome={loop:true,executed:[{id:'a',name:'fs_read',ok:true,ms:1,repaired:false}],messages:[{role:'tool',tool_call_id:'a',content:'private result'}]};
  try {
    update({[a]:3,[b]:4});assert(toolRoundDisplay(outcome,[])[0].result==='pri');
    update({[a]:0,[b]:0});const entry=toolRoundDisplay(outcome,[])[0];
    assert(entry.result_hidden && entry.result==='' && outcome.messages[0].content==='private result');
    let failed=false;try{update({[a]:5,[b]:4});}catch{failed=true;}assert(failed);
  } finally {update({[a]:null,[b]:null});}
});
Deno.test('every server setting has meaningful metadata, units, ranges and unique keys', () => {
  const settings=runtimeSettingsSnapshot().settings;
  assert(settings.length>100 && new Set(settings.map(r=>r.name)).size===settings.length);
  for(const rule of settings) {
    assert(rule.label.length>5 && rule.description.length>30 && rule.group && rule.unit);
    assert(Number.isSafeInteger(rule.min)&&Number.isSafeInteger(rule.max)&&rule.min<=rule.default&&rule.default<=rule.max,rule.name);
    for(const related of rule.dependsOn??[]) assert(settings.some(r=>r.name===related),`${rule.name} missing dependency ${related}`);
  }
});
Deno.test('browser timing controls have valid defaults and practical polling floors', async () => {
  const code=await Deno.readTextFile('ui/timing-settings.js');
  const rules=new Function(code+';return globalThis.KONO_UI_TIMINGS;')() as Record<string,{default:number;min:number;max:number;hint:string;label:string}>;
  assert(Object.keys(rules).length===48);
  for(const rule of Object.values(rules)) assert(Number.isInteger(rule.default)&&rule.min<=rule.default&&rule.default<=rule.max&&rule.hint.includes('default')&&rule.label.endsWith('(ms)'));
  assert(rules.timing_boot_1.min>=5000 && rules.timing_workspace_1.min>=500);
});
