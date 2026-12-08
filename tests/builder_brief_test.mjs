import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const code = await readFile('ui/builder-brief.js', 'utf8');
function setup() {
  const nodes = {}, saved = new Map(), writes = [];
  for (const id of ['intent', 'acceptance', 'scenarios', 'brief-status', 'brief-save', 'brief-load', 'brief-clear']) {
    nodes['#builder-' + id] = { value: '', textContent: '', disabled: false, handlers: {}, classList: { toggle() {} }, addEventListener(k, f) { this.handlers[k] = f; } };
  }
  let session = 'one', file = null;
  const context = vm.createContext({
    $: (id) => nodes[id], confirm: () => true,
    store: { get: (k, d) => saved.has(k) ? saved.get(k) : d, set: (k, v) => { saved.set(k, v); return true; } },
    sessionId: () => session,
    wsExec: async (name, args) => { writes.push({ name, args }); if (name === 'fs_read') { if (!file) throw new Error('missing'); return file; } },
  });
  vm.runInContext(code, context);
  return { nodes, saved, writes, context, eval: (s) => vm.runInContext(s, context), session: (s) => { session = s; }, file: (f) => { file = f; } };
}

test('brief drafts are scoped to chat and survive switching back', () => {
  const t = setup(); t.eval('builderBriefOpen()');
  t.nodes['#builder-intent'].value = 'No accounts'; t.nodes['#builder-intent'].handlers.input();
  t.session('two'); t.eval('builderBriefOpen()'); assert.equal(t.nodes['#builder-intent'].value, '');
  t.nodes['#builder-intent'].value = 'Offline'; t.nodes['#builder-intent'].handlers.input();
  t.session('one'); t.eval('builderBriefOpen()'); assert.equal(t.nodes['#builder-intent'].value, 'No accounts');
});

test('brief validation and generated instructions distinguish plans from test results', () => {
  const t = setup(); t.eval('builderBriefOpen()');
  assert.throws(() => t.eval('builderBriefValidate({version: 2})'));
  assert.throws(() => t.eval('builderBriefValidate({version: 1, intent: "x".repeat(12001), acceptance: "", scenarios: ""})'));
  assert.equal(t.eval('builderBriefPrompt(builderBriefCurrent(), false)'), '');
  t.nodes['#builder-acceptance'].value = 'Reload preserves note';
  t.nodes['#builder-scenarios'].value = 'Create note → reload';
  const build = t.eval('builderBriefPrompt(builderBriefCurrent(), false)');
  assert.match(build, /Reload preserves note/); assert.match(build, /Create note/);
  assert.match(build, /Do not claim a test passed unless a tool ran it successfully/);
  assert.match(t.eval('builderBriefPrompt(builderBriefCurrent(), true)'), /Do not claim tests were implemented or run/);
});

test('workspace save and load are explicit, validate data and preserve drafts on errors', async () => {
  const t = setup(); t.eval('builderBriefOpen()');
  t.nodes['#builder-intent'].value = 'Private';
  await t.nodes['#builder-brief-save'].handlers.click();
  assert.equal(t.writes[0].args.path, '.appbuilder/brief.json');
  assert.equal(JSON.parse(t.writes[0].args.content).intent, 'Private');
  t.file({ content: JSON.stringify({version: 1, intent: 'Local only', acceptance: 'Saved', scenarios: 'Reload'}), truncated: false });
  await t.nodes['#builder-brief-load'].handlers.click();
  assert.equal(t.nodes['#builder-intent'].value, 'Local only');
  t.file({ content: '{bad', truncated: false });
  await t.nodes['#builder-brief-load'].handlers.click();
  assert.equal(t.nodes['#builder-intent'].value, 'Local only');
  assert.match(t.nodes['#builder-brief-status'].textContent, /Could not load/);
});

test('delayed load never overwrites edits or another chat', async () => {
  const t = setup(); t.eval('builderBriefOpen()');
  let resolve;
  t.context.wsExec = () => new Promise((r) => { resolve = r; });
  const pending = t.nodes['#builder-brief-load'].handlers.click();
  t.nodes['#builder-intent'].value = 'New edit';
  resolve({ content: JSON.stringify({version: 1, intent: 'Old', acceptance: '', scenarios: ''}) });
  await pending;
  assert.equal(t.nodes['#builder-intent'].value, 'New edit');
  assert.match(t.nodes['#builder-brief-status'].textContent, /nothing was replaced/);
});
