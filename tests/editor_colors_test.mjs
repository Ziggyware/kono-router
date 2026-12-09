import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const ctx=vm.createContext({});
vm.runInContext(await readFile('ui/preferences.js','utf8'),ctx);
const parsed=(value)=>JSON.parse(vm.runInContext(`JSON.stringify(parsePreferences(${JSON.stringify(value)}))`,ctx));
test('editor theme settings accept only safe colors and known schemes',()=>{
 const p=parsed({editorTheme:'custom',editorKeyword:'#aBc123'});
 assert.equal(p.editorTheme,'custom'); assert.equal(p.editorKeyword,'#aBc123');
 for (const value of ['red','url(https://example.com)', '#fff', '#123456;', null, 1]) assert.equal(parsed({editorKeyword:value}).editorKeyword,'#c586c0');
 assert.equal(parsed({editorTheme:'unknown'}).editorTheme,'vscode');
});
test('semantic gap rendering colors comments but escapes source',async()=>{
 const c=vm.createContext({esc:s=>String(s).replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]))});
 vm.runInContext(await readFile('ui/editor-semantic.js','utf8'),c);
 const out=vm.runInContext(`editorGapMarkup(' // <img onerror=alert(1)>\\n /* hi */')`,c);
 assert.match(out,/sem-comment/); assert.match(out,/&lt;img/); assert.doesNotMatch(out,/<img/);
});
