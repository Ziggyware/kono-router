import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
const ctx = vm.createContext({ ts });
vm.runInContext(await readFile('ui/editor-refactor.js', 'utf8'), ctx);
const plan = vm.runInContext('planEditorRename', ctx);
const rename = (source, from, to = 'amount') => plan(source, 'src/app.ts', source.indexOf(from), to);

test('renames a local binding while preserving shadowed names, strings and comments', () => {
  const source = 'function f(value: number) { // value\n const text = "value"; function g(value: number) { return value; } return value + 1; }';
  const result = rename(source, 'value');
  assert.equal(result.next, 'function f(amount: number) { // value\n const text = "value"; function g(value: number) { return value; } return amount + 1; }');
  assert.equal(result.count, 2);
});
test('preserves object shorthand property names and destructuring semantics', () => {
  const source = 'function f(value: number) { return {value}; }';
  assert.equal(rename(source, 'value', 'next').next, 'function f(next: number) { return {value: next}; }');
  const destructure = 'function f({value}: {value: number}) { return value; }';
  assert.equal(rename(destructure, 'value', 'next').next, 'function f({value: next}: {value: number}) { return next; }');
});
test('refuses global or imported names, invalid names, collisions and invalid sources', () => {
  for (const source of ['export const value = 1; console.log(value);', 'import { value } from "./x"; function f(){ return value; }']) assert.throws(() => rename(source, 'value'), /function-local/);
  assert.throws(() => rename('function f(value) { return value; }', 'value', 'class'), /valid/);
  assert.throws(() => rename('function f(value) { const amount = 1; return value; }', 'value'), /already occurs/);
  assert.throws(() => rename('function f(value) { return value +', 'value'), /syntax/);
  assert.throws(() => plan('function f(value){}', 'src/app.py', 11, 'x'), /JavaScript/);
});
test('never includes comments or unrelated property names', () => {
  const source = 'function f(value: number) { const obj = {value: 1}; return value + obj.value; }';
  const result = rename(source, 'value', 'newValue');
  assert.equal(result.next, 'function f(newValue: number) { const obj = {value: 1}; return newValue + obj.value; }');
});

const move = vm.runInContext('planMoveValue', ctx);
test('move value edits both files and imports back when still used', () => {
  const source = 'export const RATE = 2;\nconsole.log(RATE);\n';
  const plan = move(source, 'src/a.ts', source.indexOf('RATE'), 'export const other = 1;\n', 'src/b.ts');
  assert.equal(plan.name, 'RATE');
  assert.equal(plan.importedBack, true);
  assert.match(plan.nextSource, /^import \{ RATE \} from '\.\/b';\nconsole\.log\(RATE\);/);
  assert.match(plan.nextTarget, /export const other = 1;\n\nexport const RATE = 2;\n$/);
});
test('move function with exported dependency imports it into target', () => {
  const source = 'export const base = 1;\nfunction add(x) { return x + base; }\n';
  const plan = move(source, 'src/a.js', source.indexOf('add'), '', 'lib/b.js');
  assert.equal(plan.deps.join(','), 'base');
  assert.match(plan.nextTarget, /^import \{ base \} from '\.\.\/src\/a';/);
  assert.match(plan.nextTarget, /export function add/);
  assert.doesNotMatch(plan.nextSource, /function add/);
});
test('move refuses unexported dependency, collision, same file', () => {
  const source = 'const base = 1;\nfunction add(x) { return x + base; }\n';
  assert.throws(() => move(source, 'a.js', source.indexOf('add'), '', 'b.js'), /unexported base/);
  assert.throws(() => move('const x = 1;\n', 'a.js', 6, 'const x = 2;\n', 'b.js'), /already declares x/);
  assert.throws(() => move('const x = 1;\n', 'a.js', 6, '', 'a.js'), /same file/);
});

const lifecycle = vm.runInContext('planObjectLifecycle', ctx);
test('object lifecycle categorizes defined/constructed/cloned/mutated/referenced', () => {
  const source = [
    'class Widget {}',
    'const w = new Widget();',
    'const copy = structuredClone(w);',
    'const spread = { ...w };',
    'w.size = 3;',
    'delete w.size;',
    'console.log(w, copy, spread);',
    'const other = { w: 1 };',
    'console.log(other.w);',
  ].join('\n');
  const plan = lifecycle(source, 'src/a.ts', source.indexOf('const w') + 6);
  assert.equal(plan.name, 'w');
  assert.equal(plan.counts.defined, 1);
  assert.equal(plan.counts.cloned, 2);
  assert.equal(plan.counts.mutated, 2);
  assert.ok(plan.counts.referenced >= 1);
  const cls = lifecycle(source, 'src/a.ts', source.indexOf('Widget'));
  assert.equal(cls.counts.defined, 1);
  assert.equal(cls.counts.constructed, 1);
});
