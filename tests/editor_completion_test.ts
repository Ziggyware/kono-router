import ts from "typescript";
import vm from "node:vm";
import { editorCompilerAsset } from "../routes/editor-assets.ts";
function assert(value: unknown, message:string): asserts value { if (!value) throw new Error(message); }
const ctx=vm.createContext({ts});
vm.runInContext(await Deno.readTextFile(new URL('../ui/editor-project.js',import.meta.url)),ctx);
vm.runInContext(await Deno.readTextFile(new URL('../ui/editor-completion-analysis.js',import.meta.url)),ctx);
const complete=vm.runInContext('completeEditor',ctx) as (source:string,path:string,offset:number,files?:Record<string,string>,lib?:string | {es5:string | null;dom:string | null})=>{start:number;items:{name:string}[]};
Deno.test('completion finds local bindings and properties without editing source',()=>{
  const text='const greeting = "hi";\ngre';
  const result=complete(text,'main.ts',text.length);
  assert(result.start===text.length-3 && result.items.some(e=>e.name==='greeting'),JSON.stringify(result));
  const prop='const user = { displayName: "Ada", count: 3 }; user.dis';
  const props=complete(prop,'main.ts',prop.length);
  assert(props.items.some(e=>e.name==='displayName'),JSON.stringify(props));
});
Deno.test('completion resolves workspace imports and ES5 declarations',async()=>{
 const lib=await (await editorCompilerAsset('library')).text();
 const text='import { user } from "./user"; user.dis';
 const result=complete(text,'src/main.ts',text.length,{'src/user.ts':'export const user = { displayName: "Ada" };'},lib);
 assert(result.items.some(e=>e.name==='displayName'),JSON.stringify(result));
 const arrays='const list = [1, 2]; list.ma';
 assert(complete(arrays,'array.ts',arrays.length,{},lib).items.some(e=>e.name==='map'),'ES5 member');
});
Deno.test('completion rejects unsupported and oversized inputs',()=>{
 let rejected=0;
 for (const [src,path,pos] of [['abc','file.py',3],['a'.repeat(100001),'a.ts',2],['abc','a.ts',9]] as const) { try { complete(src,path,pos); } catch { rejected++; } }
 assert(rejected===3,'bounds enforced');
});

Deno.test('completion derives WebGL members and enum values from declaration types', async () => {
 const es5=await (await editorCompilerAsset('library')).text();
 const dom=await (await editorCompilerAsset('dom')).text();
 const libraries={es5,dom};
 for (const [src, expected] of [
   ['const canvas = document.createElement("canvas"); const gl = canvas.getContext("webgl"); gl.COLOR_B', 'COLOR_BUFFER_BIT'],
   ['const canvas = document.createElement("canvas"); const gl = canvas.getContext("webgl2"); gl.drawArr', 'drawArrays'],
   ['enum Mode { Alpha, Beta }; const value = Mode.Be', 'Beta'],
   ['import { Mode } from "./mode"; Mode.Be', 'Beta'],
 ] as const) {
   const items=complete(src,'src/main.ts',src.length,{'src/mode.ts':'export enum Mode { Alpha, Beta }'},libraries).items;
   assert(items.some(e=>e.name===expected), `${expected} missing: ${JSON.stringify(items)}`);
 }
});
Deno.test('JavaScript JSDoc and workspace declaration files drive member suggestions', async () => {
 const es5=await (await editorCompilerAsset('library')).text(), dom=await (await editorCompilerAsset('dom')).text();
 const gl='/** @type {WebGLRenderingContext} */ let gl; gl.TEX';
 assert(complete(gl,'draw.js',gl.length,{}, {es5,dom}).items.some(e=>e.name==='TEXTURE_2D'),'JSDoc WebGL type');
 const src='import { Shade } from "./custom"; Shade.MA';
 const files={'custom.d.ts':'export declare enum Shade { MATTE, GLOSSY }'};
 assert(complete(src,'main.ts',src.length,files,{es5,dom}).items.some(e=>e.name==='MATTE'),'workspace enum declarations');
});

Deno.test('reused completion service invalidates edited and removed workspace types', () => {
 const src='import { item } from "./item"; item.ne';
 const first=complete(src,'src/main.ts',src.length,{'src/item.ts':'export const item = { newOne: 1 };'});
 assert(first.items.some(e=>e.name==='newOne'),'initial property');
 const changed=complete(src,'src/main.ts',src.length,{'src/item.ts':'export const item = { newTwo: 2 };'});
 assert(changed.items.some(e=>e.name==='newTwo') && !changed.items.some(e=>e.name==='newOne'),'updated property');
 const missing=complete(src,'src/main.ts',src.length,{});
 assert(!missing.items.some(e=>e.name==='newTwo'),'removed dependency');
});
Deno.test('unfiltered member completions include large APIs and replace identifier suffixes', async () => {
 const es5=await (await editorCompilerAsset('library')).text(), dom=await (await editorCompilerAsset('dom')).text();
 const text='const gl = document.createElement("canvas").getContext("webgl"); gl.';
 const result=complete(text,'graphics.js',text.length,{}, {es5,dom});
 for (const name of ['ACTIVE_TEXTURE','COLOR_BUFFER_BIT','TEXTURE_2D','createBuffer']) assert(result.items.some(e=>e.name===name),`${name} not available in unfiltered members`);
 const object='const item = { banana: 1, blueberry: 2 }; item.bluebrry';
 const offset=object.indexOf('item.blueb')+'item.blueb'.length;
 const result2=complete(object,'x.ts',offset);
 assert(result2.start===object.indexOf('bluebrry') && (result2 as {end?:number}).end===object.length,'replacement covers entire identifier');
 assert(result2.items.some(e=>e.name==='blueberry'),'member survives prefix filtering');
 const enums='enum Kind { First, Second }; Kind.';
 assert(complete(enums,'x.ts',enums.length).items.some(e=>e.name==='Second'),'enum after dot');
});
Deno.test('completion uses workspace ambient declarations, aliases, and package metadata',()=>{
 const files={
  'tsconfig.json':'{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["src/*"]}}}',
  'src/widget.ts':'export const widget = { label: "hi" };',
  'globals.d.ts':'declare const environment: { mode: string };',
  'node_modules/lib/package.json':'{"name":"lib","types":"types/index.d.ts"}',
  'node_modules/lib/types/index.d.ts':'export declare const service: { request(url: string): number };',
 };
 for(const [text,expected] of [
  ['import { widget } from "@app/widget"; widget.la','label'],
  ['import { service } from "lib"; service.req','request'],
  ['environment.mo','mode'],
 ] as const) assert(complete(text,'src/main.ts',text.length,files).items.some(e=>e.name===expected),expected);
});
Deno.test('modern browser library supplies Promise and Map completions',async()=>{
 const browser=await (await editorCompilerAsset('browser')).text();
 const inspect=complete as unknown as (source:string,path:string,offset:number,files:Record<string,string>,lib:{browser:string})=>{items:{name:string}[]};
 for(const [src,name] of [['Promise.res','resolve'],['const entries = new Map<string, number>(); entries.se','set'],['document.cre','createElement']] as const) assert(inspect(src,'main.ts',src.length,{}, {browser}).items.some(e=>e.name===name),name);
});
Deno.test('completion updates path aliases after config changes',()=>{
 const src='import { object } from "@cfg/item"; object.';
 const files={ 'tsconfig.json':'{"compilerOptions":{"paths":{"@cfg/*":["one/*"]}}}', 'one/item.ts':'export const object = { first: 1 };', 'two/item.ts':'export const object = { second: 2 };' };
 assert(complete(src,'main.ts',src.length,files).items.some(e=>e.name==='first'),'initial alias');
 files['tsconfig.json']='{"compilerOptions":{"paths":{"@cfg/*":["two/*"]}}}';
 const next=complete(src,'main.ts',src.length,files);
 assert(next.items.some(e=>e.name==='second') && !next.items.some(e=>e.name==='first'),'updated alias');
});
Deno.test('completion refreshes an import once a missing workspace declaration arrives',()=>{
 const text='import { service } from "late"; service.req';
 assert(!complete(text,'main.ts',text.length,{}).items.some(e=>e.name==='request'),'missing first');
 const files={'node_modules/late/package.json':'{"types":"index.d.ts"}','node_modules/late/index.d.ts':'export declare const service: { request(): void };'};
 assert(complete(text,'main.ts',text.length,files).items.some(e=>e.name==='request'),'resolved after load');
});
Deno.test('package entry changes invalidate cached module resolution',()=>{
 const text='import { thing } from "package-x"; thing.';
 const files={'node_modules/package-x/package.json':'{"types":"a.d.ts"}', 'node_modules/package-x/a.d.ts':'export declare const thing: { alpha: string };', 'node_modules/package-x/b.d.ts':'export declare const thing: { beta: string };'};
 assert(complete(text,'main.ts',text.length,files).items.some(e=>e.name==='alpha'),'first entry');
 files['node_modules/package-x/package.json']='{"types":"b.d.ts"}';
 const result=complete(text,'main.ts',text.length,files);
 assert(result.items.some(e=>e.name==='beta') && !result.items.some(e=>e.name==='alpha'),'updated package entry');
});
Deno.test('static HTML element IDs provide browser types to code, without GL-specific rules',async()=>{
 const browser=await (await editorCompilerAsset('browser')).text();
 const run=complete as unknown as (src:string,path:string,pos:number,files:Record<string,string>,lib:{browser:string})=>{items:{name:string}[]};
 const html='<canvas id="viewport"></canvas><audio id="music"></audio><input id="searchbox">';
 for(const [src,want] of [
 ['const canvas = document.getElementById("viewport"); const gl = canvas.getContext("webgl"); gl.COLOR_B','COLOR_BUFFER_BIT'],
 ['const canvas = document.querySelector("#viewport"); const ctx = canvas.getContext("2d"); ctx.fillR','fillRect'],
 ['const audio = document.getElementById("music"); audio.pl','play'],
 ['const input = document.getElementById("searchbox"); input.val','value'],
 ] as const){const out=run(src,'src/main.js',src.length,{'index.html':html},{browser});assert(out.items.some(e=>e.name===want),`${want}: ${JSON.stringify(out.items)}`);}
});
Deno.test('completion works inside inline HTML scripts with original replacement offsets',async()=>{
 const browser=await (await editorCompilerAsset('browser')).text();
 const run=complete as unknown as (src:string,path:string,pos:number,files:Record<string,string>,lib:{browser:string})=>{start:number;end:number;items:{name:string}[];reason?:string};
 const src='<canvas id="screen"></canvas>\n<script type="module">const canvas = document.getElementById("screen"); const gl = canvas.getContext("webgl"); gl.COLOR_B</script>';
 const pos=src.indexOf('</script>');const result=run(src,'index.html',pos,{}, {browser});
 assert(result.items.some(e=>e.name==='COLOR_BUFFER_BIT'),JSON.stringify(result));
 assert(src.slice(result.start,result.end)==='COLOR_B','original HTML range');
 const outside=run(src,'index.html',5,{}, {browser});assert(outside.items.length===0 && !!outside.reason,'markup not treated as code');
});
Deno.test('HTML ID inference updates with workspace edits and avoids conflicting tags',async()=>{
 const browser=await(await editorCompilerAsset('browser')).text();
 const run=complete as unknown as (src:string,path:string,pos:number,files:Record<string,string>,lib:{browser:string})=>{items:{name:string}[]};
 const src='const gl = document.getElementById("view").getContext("webgl2"); gl.';
 const get=(files:Record<string,string>)=>run(src,'main.js',src.length,files,{browser}).items;
 assert(get({'a.html':'<canvas id="view"></canvas>'}).some(e=>e.name==='createVertexArray'),'WebGL2 members');
 assert(!get({'a.html':'<div id="view"></div>'}).some(e=>e.name==='createVertexArray'),'changed tag invalidates type');
 assert(!get({'a.html':'<canvas id="view"></canvas>','b.html':'<div id="view"></div>'}).some(e=>e.name==='createVertexArray'),'conflicting IDs stay unknown');
});
Deno.test('HTML completion does not treat inert scripts or comments as code or elements',async()=>{
 const browser=await(await editorCompilerAsset('browser')).text();
 const run=complete as unknown as (src:string,path:string,pos:number,files:Record<string,string>,lib:{browser:string})=>{items:{name:string}[];reason?:string};
 const src='<!-- <canvas id="fake"> --><script type="application/json">{"test":1}</script>';
 assert(!!run(src,'index.html',src.indexOf('test'),{}, {browser}).reason,'JSON script excluded');
 const js='const gl = document.getElementById("fake").getContext("webgl"); gl.';
 assert(!run(js,'main.js',js.length,{'index.html':src},{browser}).items.some(e=>e.name==='clearColor'),'comment is not markup');
});
