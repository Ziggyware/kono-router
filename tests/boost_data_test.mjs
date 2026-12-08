import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const values = new Map();
const ctx = vm.createContext({ store: { get: (k, d) => values.get(k) ?? d, set: (k, v) => { values.set(k, v); return true; } } });
for (const f of ['boost-config', 'boost-profiles', 'improvement-data', 'pixel-sampling']) vm.runInContext(fs.readFileSync(`ui/${f}.js`, 'utf8'), ctx);
const run = (s) => vm.runInContext(s, ctx);
test('boost profiles validate scope, priorities, hostile imports and bounded objectives', () => {
  for (const config of [{ maxFiles: 0 }, { maxFiles: 26 }, { maxFiles: 1.5 }, { path: '../secret.ts' }, { path: '/root' }, { path: 'a\\b' }, { weights: { evil: 5 } }, { weights: { security: -1 } }, { weights: [] }, { target: 'unverified' }, { intensity: 'unlimited' }, { objectives: 'x'.repeat(1201) }, { unknown: true }]) {
    assert.throws(() => run(`boostParse(${JSON.stringify(config)})`));
  }
  assert.equal(run('boostParse({}).weights.modernization'), 5);
  run("boostSaveProfile('Team web', boostParse({ target: 'web2024', weights: { accessibility: 5 } }))");
  assert.equal(run("boostProfiles()['Team web'].target"), 'web2024');
  assert.throws(() => run(`boostImport(${JSON.stringify(JSON.stringify({ version: 1, profiles: { 'Team web': {} } }))})`), /overwrite/);
  assert.throws(() => run(`boostSaveProfile('__proto__', {})`));
  assert.throws(() => run('boostSaveProfile("Modern web", {})'));
  run(`boostImport(${JSON.stringify(JSON.stringify({ version: 1, profiles: { 'New team': { intensity: 'focused' } } }))})`);
  assert.equal(run("boostProfiles()['New team'].intensity"), 'focused');
});
test('scope planning globs respect recursive boundaries and exclusions', () => {
  for (const path of ['src/a.ts', 'src/deep/b.tsx', 'main.js', 'style.css']) assert.equal(run(`boostMatches(boostParse({scope:'workspace'}),${JSON.stringify(path)})`), true);
  for (const path of ['node_modules/a.js', 'src/vendor/a.js', 'build/main.js', 'main.min.js', 'image.png']) assert.equal(run(`boostMatches(boostParse({scope:'workspace'}),${JSON.stringify(path)})`), false);
  assert.equal(run("boostMatches(boostParse({scope:'folder',path:'src'}),'src/a.ts')"), true);
  assert.equal(run("boostMatches(boostParse({scope:'folder',path:'src'}),'src-other/a.ts')"), false);
  assert.equal(run("boostMatches(boostParse({path:'main.js'}),'other.js')"), false);
  assert.equal(run("boostGlob('*a'.repeat(200) + 'z', 'a'.repeat(500))"), false);
  assert.equal(run("boostGlob('**/a', 'ba')"), false);
  assert.equal(run("boostMatches(boostParse({scope:'workspace',include:'**/*.tsx,**/*.css'}),'main.ts')"), false);
});
test('configured edit limits remain hard limits, not merely prompt guidance', () => {
  const proposal = JSON.stringify({ reason: 'bounded', edits: [{ old: 'a', new: 'b' }, { old: 'c', new: 'd' }] });
  assert.throws(() => run(`improvementProposal(${JSON.stringify(proposal)},'ac',boostParse({intensity:'focused'}))`));
  assert.equal(run(`improvementProposal(${JSON.stringify(proposal)},'ac',boostParse({intensity:'balanced'})).source`), 'bd');
});
test('pixel coordinates include exact corners, center, quarters, edges and bounded custom pairs', () => {
  assert.equal(run('pixelPoints(100,80).length'), 13);
  assert.equal(run("JSON.stringify(pixelPoints(100,80).find(p=>p[0]==='bottom-right'))"), '["bottom-right",99,79]');
  assert.equal(run("JSON.stringify(pixelPoints(100,80).find(p=>p[0]==='center'))"), '["center",49,39]');
  assert.equal(run("pixelPoints(100,80,'10,20; 99,79').length"), 15);
  for (const pair of ['100,0', '-1,0', '1.5,0', 'eval(1)', '0,0;'.repeat(33)]) assert.throws(() => run(`pixelPoints(100,80,${JSON.stringify(pair)})`));
});
