import ts from "typescript";
import vm from "node:vm";
import { editorCompilerAsset } from "../routes/editor-assets.ts";
function assert(value: unknown, message:string): asserts value { if (!value) throw new Error(message); }
const ctx=vm.createContext({ts});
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
