import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { webcrypto, createHash } from 'node:crypto';
const c = vm.createContext({ crypto: webcrypto, TextEncoder, btoa, structuredClone });
vm.runInContext(await readFile('ui/improvement-data.js', 'utf8'), c);
const proposal = (raw, source) => JSON.parse(vm.runInContext(`JSON.stringify(improvementProposal(${JSON.stringify(raw)}, ${JSON.stringify(source)}))`, c));
test('improvement proposals use bounded, unique, exact replacements and preserve literal dollar signs', () => {
  const source = 'const a = 1;';
  assert.equal(proposal(JSON.stringify({ reason: 'test', edits: [{ old: 'a = 1', new: 'a = "$&"' }] }), source).source, 'const a = "$&";');
  assert.equal(proposal('{"reason":"nothing justified","edits":[]}', source).changed, false);
  for (const value of ['not json', '```json\n{}\n```', 'null', '{}', '{"reason":"","edits":[]}', JSON.stringify({ reason: 'x', edits: [{ old: '', new: 'x' }] }), JSON.stringify({ reason: 'x', edits: [{ old: 'missing', new: 'x' }] }), JSON.stringify({ reason: 'x', edits: [{ old: 'a', new: 'x'.repeat(4001) }] }), JSON.stringify({ reason: 'x', edits: Array(4).fill({ old: 'a', new: 'b' }) })]) assert.throws(() => proposal(value, source));
  assert.throws(() => proposal('{"reason":"x","edits":[{"old":"a","new":"b"}]}', 'a a'));
});
test('history validates bounds and source hashes match workspace content ids', async () => {
  assert.equal(vm.runInContext('improvementRecord(null).cursor', c), -1);
  for (const v of [{}, { rev: 0 }, [], { rev: -1 }]) assert.throws(() => vm.runInContext(`improvementRecord(${JSON.stringify(v)})`, c));
  const source = 'source π 😀';
  const actual = await vm.runInContext(`improvementHash(${JSON.stringify(source)})`, c);
  assert.equal(actual, createHash('sha256').update(source).digest().subarray(0, 16).toString('base64url'));
});
test('source settings reject hostile or unbounded persisted values', async () => {
  const ctx = vm.createContext({}); vm.runInContext(await readFile('ui/preferences.js', 'utf8'), ctx);
  for (const raw of ['"true"', '1', 'null', '{}']) assert.equal(vm.runInContext(`parsePreferences({improve:${raw}}).improve`, ctx), false);
  for (const raw of ['29', '3601', '1.5', '"60"']) assert.equal(vm.runInContext(`parsePreferences({improveInterval:${raw}}).improveInterval`, ctx), 120);
  assert.equal(vm.runInContext('parsePreferences({improve:true,improveInterval:30}).improve', ctx), true);
});

test('rolling history keeps the original and selected checkpoint while adding new versions', () => {
  vm.runInContext(`
    var history = { versions: Array.from({length:10}, (_, i) => ({sha:'v' + i})), cursor: 4 };
    improvementAppendVersion(history, {sha:'next'});
  `, c);
  const result = JSON.parse(vm.runInContext('JSON.stringify(history)', c));
  assert.equal(result.versions.length, 10);
  assert.deepEqual(result.versions.map(v => v.sha), ['v0','v2','v3','v4','v5','v6','v7','v8','v9','next']);
  assert.equal(result.cursor, 9);
  vm.runInContext(`improvementAppendVersion(history, {sha:'next'})`, c);
  assert.equal(vm.runInContext('history.versions.length', c), 10);
});

test('repeated appends remain bounded and retain the active and original checkpoints', () => {
  vm.runInContext(`
    var rolling = { versions: [{sha:'original'}], cursor: 0 };
    for (let i=0; i<50; i++) improvementAppendVersion(rolling, {sha:'v'+i});
  `, c);
  const result = JSON.parse(vm.runInContext('JSON.stringify(rolling)', c));
  assert.equal(result.versions.length, 10);
  assert.equal(result.versions[0].sha, 'original');
  assert.equal(result.versions[result.cursor].sha, 'v49');
  assert.equal(result.versions[result.cursor-1].sha, 'v48');
});
