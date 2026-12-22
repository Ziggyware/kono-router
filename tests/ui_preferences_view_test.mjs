import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const schema = await readFile('ui/preferences.js', 'utf8');
const view = await readFile('ui/preferences-view.js', 'utf8');
function fixture() {
  const nodes = new Map(), vars = new Map(), saved = [];
  function node(tag = 'div') {
    return { tag, type: '', value: '', checked: false, disabled: false, textContent: '', children: [], handlers: {},
      set id(value) { this._id = value; nodes.set('#' + value, this); }, get id() { return this._id; },
      setAttribute() {}, append(...children) { this.children.push(...children); }, add(item) { this.children.push(item); },
      addEventListener(type, fn) { this.handlers[type] = fn; }, reportValidity() { return true; },
    };
  }
  for (const id of ['preference-fields','how-preference-fields','appearance-preference-fields','component-preference-fields','editor-preference-fields','source-preference-fields','research-preference-fields','preference-status','source-preference-status','appearance-preference-status','component-preference-status','editor-preference-status','research-preference-status','cinput','send-hint','reset-appearance-preferences','reset-component-preferences','reset-editor-preferences','reset-preferences']) nodes.set('#'+id,node());
  const root = { dataset: {}, style: { setProperty(k,v){vars.set(k,v)}, removeProperty(k){vars.delete(k)} } };
  const ctx = vm.createContext({document:{documentElement:root,createElement:node}, Option:class {constructor(label,value){this.label=label;this.value=value}}, $:s=>nodes.get(s), $$:()=>[], store:{set:(_k,v)=>{saved.push(JSON.parse(JSON.stringify(v)));return true},del(){}}, conv:{messages:[]} });
  vm.runInContext(schema,ctx); vm.runInContext('let preferences = parsePreferences(null);',ctx); vm.runInContext(view,ctx);
  return {nodes,vars,root,saved};
}
test('settings change live, validate, persist and reset by group',()=>{
 const {nodes,vars,root,saved}=fixture();
 const change=(key,value)=>{const el=nodes.get('#pref-'+key); if(el.type==='checkbox')el.checked=value; else if(el.type==='number')el.valueAsNumber=value; else el.value=value; el.handlers.change();};
 assert.equal(nodes.get('#pref-componentUserBg').disabled,true);
 change('componentUserCustom',true); change('componentUserBg','#123456'); change('chatFontSize',20); change('editorFontSize',19);
 assert.equal(root.dataset.componentUser,'custom'); assert.equal(vars.get('--component-user-bg'),'#123456'); assert.equal(vars.get('--chat-font-size'),'20px');
 assert.equal(saved.at(-1).editorFontSize,19); assert.equal(nodes.get('#component-preference-status').textContent,'Saved on this device.');
 nodes.get('#reset-component-preferences').handlers.click();
 assert.equal(root.dataset.componentUser,'default'); assert.equal(vars.get('--chat-font-size'),'14px'); assert.equal(vars.get('--editor-font-size'),'19px');
 change('uiFocusCustom',true); change('uiFocusColor','#abcdef'); assert.equal(vars.get('--ui-focus-color'),'#abcdef');
 change('uiFocusCustom',false); assert.equal(vars.has('--ui-focus-color'),false);
});
test('research group renders and look-and-feel attributes land on :root',()=>{
 const {nodes,root,saved}=fixture();
 const change=(key,value)=>{const el=nodes.get('#pref-'+key); if(el.type==='checkbox')el.checked=value; else el.value=value; el.handlers.change();};
 assert.ok(nodes.get('#pref-researchQuality'),'research quality select rendered');
 assert.ok(nodes.get('#pref-researchCitations'),'research citations toggle rendered');
 assert.ok(nodes.get('#pref-researchScope'),'research scope select rendered');
 change('researchQuality','deep'); change('researchScope','primary'); change('researchCitations',false);
 assert.equal(saved.at(-1).researchQuality,'deep');
 assert.equal(nodes.get('#research-preference-status').textContent,'Saved on this device.');
 change('uiCorner','round'); change('uiDepth','deep'); change('uiAccentGlow',true); change('uiGrain',true);
 assert.equal(root.dataset.corner,'round'); assert.equal(root.dataset.depth,'deep');
 assert.equal(root.dataset.accentGlow,'on'); assert.equal(root.dataset.grain,'on');
});
test('settings reject malformed persisted color, choices and bounds',()=>{
 const ctx=vm.createContext({}); vm.runInContext(schema,ctx);
 const data=JSON.parse(vm.runInContext(`JSON.stringify(parsePreferences({componentUserBg:'url(unsafe)',chatFontSize:99,editorAutoPairs:'false',uiFont:'bad',editorPopupWidth:9999}))`,ctx));
 assert.equal(data.componentUserBg,'#2d3642'); assert.equal(data.chatFontSize,14); assert.equal(data.editorAutoPairs,true); assert.equal(data.uiFont,'system'); assert.equal(data.editorPopupWidth,330);
});
