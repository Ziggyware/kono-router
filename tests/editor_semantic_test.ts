import ts from "typescript";
import vm from "node:vm";
import { editorCompilerAsset } from "../routes/editor-assets.ts";
interface Token { start: number; end: number; kind: string; role: string; symbol: string; band: number; detail: string }
interface Analysis { tokens: Token[]; status: string }
const context = vm.createContext({ ts });
for (const name of ["editor-project", "editor-token", "editor-analysis"]) vm.runInContext(await Deno.readTextFile(new URL(`../ui/${name}.js`, import.meta.url)), context);
const analyze = vm.runInContext("analyzeEditor", context) as (source: string, path: string, library?: string, workspaceFiles?: Record<string, string>) => Analysis;
function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
const occurrences = (source: string, result: Analysis, name: string) => result.tokens.filter((t) => source.slice(t.start, t.end) === name);
Deno.test("editor resolves bindings, shadowing, read/write roles and literal initializers", () => {
  const source = 'let total = 12; total = 8; total += 2; total++; function add(total: number) { return total + 1; } const greeting = "<img onerror=alert(1)>";';
  const result = analyze(source, "sample.ts"), uses = occurrences(source, result, "total");
  assert(uses.map((t) => t.role).join() === "declaration,write,readwrite,readwrite,declaration,read", "read/write roles");
  assert(uses[0].symbol === uses[3].symbol && uses[4].symbol === uses[5].symbol && uses[0].symbol !== uses[4].symbol, "lexical identity, not name matching");
  assert(uses[0].band !== uses[4].band, "shadowed binding has another band");
  assert(uses[1].detail.includes("literal initializer: 12") && uses[1].detail.includes("type: number"), "initial literal is not claimed to be current value");
  assert(occurrences(source, result, "greeting")[0].detail.includes('<img onerror=alert(1)>'), "value text retained");
});
Deno.test("editor preserves AST token ranges through regex, templates, Unicode, comments and JSX", () => {
  for (const [path, source] of [
    ["sample.ts", 'const π = -0x10; /* hi */ const rx = /[{}]/g; const msg = `x${π + 1}`;'],
    ["sample.tsx", 'const a = <div title="value">hello {1 + 2}</div>;'],
  ]) {
    const result = analyze(source, path); let end = 0;
    assert(result.tokens.length > 5, result.status);
    for (const token of result.tokens) { assert(token.start >= end && token.end > token.start && token.end <= source.length, "ordered exact ranges"); end = token.end; }
    assert(result.tokens.some((t) => t.kind === "string"), "strings parsed");
  }
});
Deno.test("editor resolves relative imports across loaded workspace modules", async () => {
  const library = await (await editorCompilerAsset("library")).text();
  const source = 'import { answer, label } from "./values.js"; const output = label(String(answer));';
  const files = { "src/values.ts": 'export const answer = 42; export function label(name: string) { return `Hi ${name}`; }' };
  const result = analyze(source, "src/main.ts", library, files);
  const answer = occurrences(source, result, "answer").at(-1)!;
  const label = occurrences(source, result, "label").at(-1)!;
  assert(answer.detail.includes("type: 42") || answer.detail.includes("type: number"), `imported type should resolve: ${answer.detail}`);
  assert(answer.detail.includes("workspace declaration /src/values.ts") && answer.detail.includes("literal initializer: 42"), `origin and initializer should resolve: ${answer.detail}`);
  assert(label.detail.includes("type: (name: string) => string"), `imported function signature should resolve: ${label.detail}`);
  assert(result.status.includes("1 local module(s) indexed"), result.status);
});

Deno.test("editor does not execute expressions or invent imported/runtime values", () => {
  const source = 'import { remote } from "./other"; const run = (() => { throw new Error("EXECUTED"); })(); const result = remote(run); const {x} = {x: 2}; console.log(x);';
  const result = analyze(source, "sample.js");
  assert(occurrences(source, result, "run")[0].detail.includes("requires evaluation"), "call result unknown");
  assert(occurrences(source, result, "remote").every((t) => t.detail.includes("value: unknown")), "external values unknown");
  const x = occurrences(source, result, "x").filter((t) => t.role !== "property");
  assert(x[0].symbol === x.at(-1)?.symbol, "destructuring binding references");
  assert(analyze("const x =", "bad.ts").tokens.length === 0, "malformed source falls back");
  assert(analyze(" ".repeat(100001), "big.ts").tokens.length === 0, "bounded input");
});
Deno.test("editor serves only the pinned compiler as a cacheable JS asset", async () => {
  const response = await editorCompilerAsset();
  assert(response.status === 200, "local compiler available");
  assert(response.headers.get("Content-Type")?.includes("javascript"), "JS content type");
  assert(response.headers.get("Cache-Control")?.includes("immutable"), "versioned cache");
  assert((await response.text()).includes('5.9.3'), "pinned TypeScript source");
  const library = await (await editorCompilerAsset("library")).text();
  const src = "const values = [1, 2];";
  assert(occurrences(src, analyze(src, "array.ts", library), "values")[0].detail.includes("type: number[]"), "official core types resolve arrays");
});
Deno.test("editor handles assignment patterns, shorthand bindings and private fields", () => {
  const source = 'let x = 0; ([x] = [2]); ({x} = {x: 3}); for (x of [4]) {} const obj = {x}; class Box { #size = 2; get() { return this.#size; } }';
  const result = analyze(source, "patterns.ts"), x = occurrences(source, result, "x");
  assert(x.map((t) => t.role).join() === "declaration,write,write,property,write,read", "assignment pattern roles");
  const privateName = occurrences(source, result, "#size");
  assert(privateName[0].symbol === privateName[1].symbol && privateName[0].detail.includes("initializer: 2"), "private field identity/value");
});
Deno.test("semantic definition points at the resolved binding including relative imports", () => {
  const source = 'import { item } from "./dep"; function run(item: string) { return item; } console.log(item);';
  const result = analyze(source, "src/main.ts", undefined, {"src/dep.ts":"export const item = 42;"});
  const uses = occurrences(source, result, "item") as Array<Token & {definition?: {path:string;line:number;col:number}}>;
  assert(uses.at(-1)?.definition?.path === "src/dep.ts", "import use resolves to imported declaration");
  assert(uses[2].definition?.path === "src/main.ts" && uses[2].definition?.col !== uses[0].definition?.col, "shadowed parameter resolves locally");
});
Deno.test("semantic inspection infers WebGL types from official DOM declarations", async () => {
  const es5 = await (await editorCompilerAsset("library")).text();
  const dom = await (await editorCompilerAsset("dom")).text();
  const text = 'const gl = document.createElement("canvas").getContext("webgl"); gl.COLOR_BUFFER_BIT;';
  const inspect = analyze as unknown as (source:string,path:string,library:{es5:string;dom:string})=>Analysis;
  const result = inspect(text, "draw.ts", {es5,dom});
  const gl = occurrences(text,result,"gl").at(-1)!;
  assert(gl.detail.includes('WebGLRenderingContext'),gl.detail);
  assert(occurrences(text,result,'COLOR_BUFFER_BIT')[0].detail.includes('type: 16384'), 'numeric constant type inferred from lib.dom');
  assert(result.status.includes('browser types'), result.status);
});
Deno.test('semantic analysis resolves ambient declarations, project aliases, and workspace packages', () => {
 const files={
  'tsconfig.json':'{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["src/*"]}}}',
  'src/widget.ts':'export const widget = {label:"hi"};',
  'globals.d.ts':'declare const environment: { mode: "local" | "prod" };',
  'node_modules/lib/package.json':'{"name":"lib","types":"types/index.d.ts"}',
  'node_modules/lib/types/index.d.ts':'export declare const service: { request(url: string): number };',
 };
 const text='import { widget } from "@app/widget"; import { service } from "lib"; widget.label; service.request("/"); environment.mode;';
 const result=analyze(text,'src/main.ts',undefined,files);
 for (const word of ['widget','service','environment','request','mode']) {
  const t=occurrences(text,result,word).at(-1)!;
  assert(!t.detail.includes('unavailable'),`${word}: ${t.detail}`);
 }
 assert(occurrences(text,result,'request')[0].detail.includes('string'), 'package type signature');
});
Deno.test('official bundled modern library resolves ES2022 and browser globals', async () => {
 const response=await editorCompilerAsset('browser');
 assert(response.status===200 && response.headers.get('cache-control')?.includes('immutable'),'versioned library');
 const browser=await response.text();
 const inspect = analyze as unknown as (source:string,path:string,library:{browser:string})=>Analysis;
 const text='const pending = Promise.resolve(42); const entries = new Map<string, number>(); document.body;';
 const result=inspect(text,'main.ts',{browser});
 for(const name of ['Promise','Map','document']) assert(!occurrences(text,result,name)[0].detail.includes('unavailable'),name);
 assert(occurrences(text,result,'pending')[0].detail.includes('Promise<number>'),occurrences(text,result,'pending')[0].detail);
 assert(result.status.includes('ES2022'),result.status);
});
Deno.test('unresolved names, properties and imports get distinct truthful explanations', () => {
 const text='import { missing } from "./missing"; missing(); const obj = { x: 1 }; obj.mistyped; undeclared;';
 const result=analyze(text,'src/main.ts');
 assert(occurrences(text,result,'missing').at(-1)!.detail.includes('"./missing" could not be resolved'), 'missing import names its target');
 assert(occurrences(text,result,'mistyped')[0].detail.includes('not found on type'), 'missing property identifies receiver');
 assert(occurrences(text,result,'undeclared')[0].detail.includes('name is not declared'), 'unbound local name is not misdiagnosed as an import');
});
Deno.test('semantic inspection infers canvas contexts from bounded static HTML IDs', async () => {
 const browser=await(await editorCompilerAsset('browser')).text();
 const inspect=analyze as unknown as (source:string,path:string,lib:{browser:string},files:Record<string,string>)=>Analysis;
 const source='const canvas = document.getElementById("viewport"); const gl = canvas.getContext("webgl"); gl.clearColor(0, 0, 0, 1);';
 const result=inspect(source,'src/main.js',{browser},{'index.html':'<canvas id="viewport"></canvas>'});
 assert(occurrences(source,result,'canvas')[0].detail.includes('HTMLCanvasElement'),occurrences(source,result,'canvas')[0].detail);
 assert(occurrences(source,result,'gl')[0].detail.includes('WebGLRenderingContext'),occurrences(source,result,'gl')[0].detail);
 assert(occurrences(source,result,'clearColor')[0].detail.includes('number'),occurrences(source,result,'clearColor')[0].detail);
 assert(result.status.includes('static HTML ID types are approximate'),result.status);
 const conflict=inspect(source,'src/main.js',{browser},{'a.html':'<canvas id="viewport"></canvas>','b.html':'<div id="viewport"></div>'});
 assert(!occurrences(source,conflict,'gl')[0].detail.includes('WebGLRenderingContext'),'conflicting IDs are not assumed to be a canvas');
});
Deno.test('inline HTML scripts expose semantic tokens with original offsets and definitions', async () => {
 const browser=await(await editorCompilerAsset('browser')).text();
 const inspect=analyze as unknown as (source:string,path:string,lib:{browser:string},files?:Record<string,string>)=>Analysis;
 const text='<canvas id="view"></canvas>\n<script>const canvas = document.getElementById("view"); const gl = canvas.getContext("webgl"); gl.clearColor(0,0,0,1);</script><script type="application/json">{"ignored": true}</script><script type="module">const count = 3; count;</script>';
 const result=inspect(text,'index.html',{browser});
 const gl=occurrences(text,result,'gl')[0] as Token & {definition?:{path:string}};
 assert(gl.detail.includes('WebGLRenderingContext'),gl.detail);
 assert(gl.definition?.path==='index.html','definition points to original HTML');
 assert(occurrences(text,result,'clearColor').length===1,'HTML source offsets preserved');
 assert(occurrences(text,result,'count').length===2,'second script analyzed');
 assert(!result.tokens.some(t=>text.slice(t.start,t.end)==='ignored'),'JSON excluded');
 assert(result.status.includes('analyzed separately'),result.status);
});
Deno.test('inline HTML analysis isolates syntax failures and bounds work',()=>{
 const html='<script>const bad = ;</script>'+Array.from({length:5},(_,i)=>`<script>const ok${i} = ${i};</script>`).join('');
 const result=analyze(html,'index.html');
 assert(result.status.includes('syntax errors') && result.status.includes('four-script limit'),result.status);
 assert(occurrences(html,result,'ok0').length===1,'valid scripts survive invalid neighbor');
 assert(occurrences(html,result,'ok3').length===0,'script limit honored');
});
