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
 assert.equal(parsed({editorTheme:'unknown'}).editorTheme,'vscodeDark');
});
test('fallback highlighting colors comments but escapes source',async()=>{
  const src=await readFile('ui/core-markdown.js','utf8');
  const start=src.indexOf('function highlightCode(');
  const body=src.slice(start, src.indexOf('\nfunction ', start+10));
  const c=vm.createContext({});
  vm.runInContext(body,c);
  const out=vm.runInContext(`highlightCode(' // <img onerror=alert(1)>\\n /* hi */', 'js')`,c);
  assert.match(out,/hl-comm/); assert.match(out,/&lt;img/); assert.doesNotMatch(out,/<img/);
});

test('interface and editor configuration validate independently',()=>{
 const p=parsed({uiPalette:'custom',uiAccent:'#112233',editorTheme:'vscodeDark',editorFontSize:20,editorSuggestionDelay:0,editorPopupCustom:true,editorPopupText:'#abcdef'});
 assert.equal(p.uiAccent,'#112233'); assert.equal(p.editorTheme,'vscodeDark'); assert.equal(p.editorFontSize,20); assert.equal(p.editorSuggestionDelay,0); assert.equal(p.editorPopupText,'#abcdef');
 assert.equal(parsed({editorFontSize:1000,uiAccent:'red',editorSuggestionDelay:-1}).editorFontSize,12);
 assert.equal(parsed({uiAccent:'red'}).uiAccent,'#8bd4c7');
 assert.equal(parsed({editorSuggestionDelay:-1}).editorSuggestionDelay,80);
});
