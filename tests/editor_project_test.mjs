import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const ctx=vm.createContext({}); vm.runInContext(await readFile('ui/editor-project.js','utf8'),ctx);
test('bounded snapshot prioritizes imports and config over unrelated modules',()=>{
 const files=Array.from({length:200},(_,i)=>({path:`node_modules/unused${i}/index.d.ts`,bytes:100}));
 files.push({path:'src/main.ts',bytes:100},{path:'tsconfig.json',bytes:100},{path:'src/dep.ts',bytes:100},{path:'node_modules/@scope/lib/package.json',bytes:100},{path:'node_modules/@scope/lib/index.d.ts',bytes:100},{path:'too-big.ts',bytes:100001});
 const selected=ctx.editorProjectSelect(files,'src/main.ts',`import {d} from './dep.js'; import x from '@scope/lib';`);
 const paths=selected.map(f=>f.path);
 for(const p of ['src/main.ts','tsconfig.json','src/dep.ts','node_modules/@scope/lib/package.json','node_modules/@scope/lib/index.d.ts']) assert(paths.includes(p),p);
 assert.equal(selected.length,120);assert(!paths.includes('too-big.ts'));
});
