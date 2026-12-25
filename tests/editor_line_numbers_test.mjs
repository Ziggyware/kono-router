import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const source = await readFile('ui/editor-adorn.js', 'utf8');
// Include everything editorLineNumbers depends on (editorPendingChanges),
// not just the mirror function — the old slice left those unresolved and
// the test failed before reaching any assertion.
const body = source.slice(0, source.indexOf('function editorAdornAttach('));
test('line numbers track logical lines, trailing newline, scrolling and lifecycle', () => {
  let observer;
  const document = {
    createDocumentFragment: () => ({ children: [], append(row) { this.children.push(row); } }),
    createElement: () => ({ dataset: {}, textContent: '' }),
  };
  const ctx = vm.createContext({ document, ResizeObserver: class { constructor(fn) { this.fn = fn; observer = this; } observe(ed) { this.ed = ed; } disconnect() { this.disconnected = true; } } });
  vm.runInContext(body, ctx);
  const mirror = { style: {}, replaceChildren(f) { this.rows = f.children; this.updates = (this.updates || 0) + 1; } };
  const wrap = { querySelector: () => mirror, style: { setProperty(k, v) { this[k] = v; } } };
  const ed = { value: 'one\n\nlast\n', scrollTop: 0, clientWidth: 400, events: {}, addEventListener(k, v) { this.events[k] = v; }, removeEventListener(k, v) { if (this.events[k] === v) delete this.events[k]; } };
  const lines = ctx.editorLineNumbers(ed, wrap);
  assert.deepEqual(mirror.rows.map(r => r.dataset.line), ['1', '2', '3', '4']);
  assert.equal(mirror.rows[1].textContent, '\u200b');
  assert.equal(wrap.style['--wi-gutter-width'], '24px');
  ed.scrollTop = 48; ed.events.scroll(); assert.equal(mirror.style.transform, 'translateY(-48px)'); assert.equal(mirror.updates, 1);
  ed.clientWidth = 235; observer.fn(); assert.equal(mirror.style.width, '235px');
  ed.value = Array(1000).fill('x').join('\n'); lines.sync(); assert.equal(mirror.rows.length, 1000); assert.equal(wrap.style['--wi-gutter-width'], '60px');
  ed.value = ''; lines.sync(); assert.equal(mirror.rows.length, 1);
  lines.detach(); assert.equal(observer.disconnected, true); assert.equal(ed.events.scroll, undefined);
});

test('gutter measures the widest digit and reacts to font loading', () => {
  let fontEvent, removed = false, width = 20;
  const canvas = { getContext: () => ({ measureText: () => ({ width }) }) };
  const document = {
    createDocumentFragment: () => ({ children: [], append(row) { this.children.push(row); } }),
    createElement: (tag) => tag === 'canvas' ? canvas : ({ dataset: {}, textContent: '' }),
    fonts: { addEventListener: (_event, fn) => { fontEvent = fn; }, removeEventListener: (_event, fn) => { removed = fn === fontEvent; } },
  };
  const ctx = vm.createContext({ document, getComputedStyle: () => ({ fontSize: '12px', fontFamily: 'wide font', fontStyle: 'normal', fontWeight: '400', letterSpacing: '1px' }) });
  vm.runInContext(body, ctx);
  const mirror = { style: {}, replaceChildren() {} }, wrap = { querySelector: () => mirror, style: { setProperty(k, v) { this[k] = v; } } };
  const ed = { value: Array(100).fill('x').join('\n'), scrollTop: 0, clientWidth: 200, addEventListener() {}, removeEventListener() {} };
  const lines = ctx.editorLineNumbers(ed, wrap);
  assert.equal(wrap.style['--wi-gutter-width'], '75px');
  width = 24; fontEvent(); assert.equal(wrap.style['--wi-gutter-width'], '87px');
  lines.detach(); assert.equal(removed, true);
});
