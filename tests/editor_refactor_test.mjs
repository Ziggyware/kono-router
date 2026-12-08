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
