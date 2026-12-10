import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const filterScript=await readFile('ui/workspace-find.js','utf8');
const analyze=await readFile('ui/workspace-analyze.js','utf8');
const searchScript=analyze.slice(analyze.indexOf('async function wiWorkspaceFind('), analyze.indexOf('function wiWordAtCaret()'));
const context=vm.createContext({}); vm.runInContext(filterScript,context);
const run=(s)=>vm.runInContext(s,context);
test('folders and files combine as unions within type, intersections across types, exclusions win',()=>{
 const f=run(`findParseFilters('foo\\\\;*.cs;!bin\\\\')`);
 const match=(p)=>context.findMatchesPath(p,f);
 assert(match('foo/main.cs')); assert(match('nested/foo/src/main.cs'));
 assert(!match('foo/bin/main.cs')); assert(!match('foo/src/bin/a.cs')); assert(!match('other/main.cs')); assert(!match('foo/main.js')); assert(!match('foo/bar.csproj'));
});
test('supports paths, globs, case sensitive names, file exclusions, and rejects traversal',()=>{
 const f=run(`findParseFilters('src/core/;*.js;*.ts;!*.test.ts;!vendor/')`);
 const match=(p)=>context.findMatchesPath(p,f);
 assert(match('src/core/a.js')); assert(match('src/core/deep/a.ts')); assert(!match('src/core/deep/a.test.ts')); assert(!match('src/core/vendor/a.js')); assert(!match('src/cored/a.js'));
 assert(context.findMatchesPath('src/a.ts',run(`findParseFilters('src/**/*.ts')`)));
 assert(context.findMatchesPath('src/nested/a.ts',run(`findParseFilters('src/**/*.ts')`)));
 assert(!context.findMatchesPath('src/nested/a.TS',run(`findParseFilters('*.ts')`)));
 for(const v of ['../secret/','!','/outside/','src//file']) assert.throws(()=>context.findParseFilters(v));
});
test('text search is literal, with case, whole-word and per-line exclusions',()=>{
 const m=(s,q,o={})=>Array.from(context.findTextMatches(s,q,o), (match) => match.at);
 assert.deepEqual(m('Foo foobar foo','foo'),[0,4,11]);
 assert.deepEqual(m('Foo foobar foo','foo',{caseSensitive:true,wholeWord:true}),[11]);
 assert.deepEqual(m('a.b aXb','a.b'),[0]);
 assert.deepEqual(m('Foo ignored','foo',{exclude:['IGNORE']}),[]);
 assert.deepEqual(m('İ Foo','foo'),[2]);
});
test('structured matches preserve offsets, lengths and text for rendering/replacement',()=>{
 const matches=Array.from(context.findTextMatches('a.b aXb','a.b'), m=>({at:m.at,len:m.len,text:m.text}));
 assert.deepEqual(matches,[{at:0,len:3,text:'a.b'}]);
});
test('workspace search uses unsaved buffer, limits listing and reports unavailable files',async()=>{
 const cache=new Map(), editor={value:'unsaved NEEDLE',selectionStart:0}; let shown;
 const ctx=vm.createContext({Map,findParseFilters:context.findParseFilters,findMatchesPath:context.findMatchesPath,findTextMatches:context.findTextMatches,sessionId:()=> 'one',apiBase:()=>'/api', $:()=>editor,
  wsp:{editing:'foo/a.cs',cache}, wspSig:f=>`${f.bytes}:${f.mtime}`,
  wsExec:async()=>({files:[{path:'foo/a.cs',bytes:4,mtime:1},{path:'foo/bin/b.cs',bytes:5,mtime:1},{path:'foo/c.cs',bytes:3,mtime:1}],total_files:4}),
  wspFetch:async(files)=>{ for(const f of files) if(f.path!=='foo/c.cs') cache.set(f.path,{sig:`${f.bytes}:${f.mtime}`,content:'saved',binary:false}); },
  wiShowResults:(title,rows)=>{shown={title,rows}}
 }); vm.runInContext(searchScript,ctx);
 await ctx.wiWorkspaceFind('needle','foo/;*.cs;!bin/',{},()=>true);
 assert.equal(shown.rows.length,1); assert.equal(shown.rows[0].loc.path,'foo/a.cs'); assert.match(shown.title,/1 file\(s\) unavailable/); assert.match(shown.title,/1 unlisted file/);
});
