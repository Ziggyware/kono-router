import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const html = await readFile('index.html', 'utf8');
const removed = ['community', 'architect', 'plugins', 'catalog', 'lanes', 'endpoints', 'harvester', 'learning', 'ops', 'source', 'inspector'];

test('removed views have no markup, navigation or loaded scripts', async () => {
  for (const view of removed) {
    assert(!html.includes(`id="v-${view}"`), view);
    assert(!html.includes(`data-v="${view}"`), view);
    assert(!html.includes(`data-go="${view}"`), view);
  }
  for (const [, file] of html.matchAll(/(?:src|href)="\/(ui\/[^"?#]+)"/g)) await access(file);
});

test('workspace has one primary launcher instead of three duplicate entry points', () => {
  assert.match(html, /id="ws-pill"[^>]*aria-label="Open Workspace Studio"/);
  assert.doesNotMatch(html, /id="cws-btn"|data-cm="workspace"/);
  assert.equal([...html.matchAll(/aria-label="Open Workspace Studio"/g)].length, 1);
});

test('modified files flash their filename background in the tree', async () => {
  const css = await readFile('ui/dashboard.css', 'utf8');
  const layout = await readFile('ui/workspace-layout.js', 'utf8');
  const editor = await readFile('ui/workspace-editor.js', 'utf8');
  // The filename span (not the whole row) carries the flash animation.
  assert.match(css, /\.tr\.flash \.nm \{[^}]*animation: trflash/);
  assert.match(css, /@keyframes trflash \{[^}]*background: var\(--acc\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.tr\.flash \.nm \{ animation: none/);
  // Change detection flags the file and every ancestor folder.
  assert.match(layout, /wsp\.flash\.add\(p\)/);
  assert.match(layout, /parts\.slice\(0, i\)\.join\("\/"\) \+ "\/"/);
  assert.match(editor, /wsp\.flash\.has\(r\.path\) \? " flash"/);
});

test('editor textarea suppresses the focus outline vertical line', async () => {
  const css = await readFile('ui/editor.css', 'utf8');
  // The global :focus-visible accent outline lands on the textarea's left
  // edge (gutter boundary) and reads as a stray line over the code.
  assert.match(css, /#wsp-ed textarea\.wi-ed:focus-visible \{ outline: none !important; \}/);
  // Indent guides are per-line segments, not a full-width repeating grid.
  assert.match(css, /\.wi-guide \{ position:absolute; width:1px;/);
  assert.doesNotMatch(css, /background-repeat:repeat-x/);
});

test('preferences reject hostile persisted values and round-trip valid input', async () => {
  const code = await readFile('ui/preferences.js', 'utf8');
  const context = vm.createContext({});
  vm.runInContext(code, context);
  const parse = (value) => JSON.parse(vm.runInContext(`JSON.stringify(parsePreferences(${JSON.stringify(value)}))`, context));
  const defaults = parse(null);
  for (const value of [null, [], '', 5, { deadlineWarningSeconds: -1, width: 'url(evil)', send: 'bad', drafts: 'true' }]) {
    assert.deepEqual(parse(value), defaults);
  }
  const valid = { ...defaults, deadlineWarningSeconds: 30, width: 'wide', send: 'modifier', drafts: false };
  assert.deepEqual(parse(valid), valid);
  assert.deepEqual(parse(parse(valid)), valid);
  for (const seconds of [0, -1, 121, 1.5, '30', null]) assert.equal(parse({ deadlineWarningSeconds: seconds }).deadlineWarningSeconds, defaults.deadlineWarningSeconds);
  for (const seconds of [10, 30]) assert.equal(parse({ deadlineWarningSeconds: seconds }).deadlineWarningSeconds, seconds);
  assert(!Object.hasOwn(parse({ unknown: true, __proto__: {} }), 'unknown'));
});

test('workspace keeps code and preview directly selectable and strips token identity bands', async () => {
  const adorn = await readFile('ui/editor-adorn.js', 'utf8');
  const editorCss = await readFile('ui/editor.css', 'utf8');
  const editor = await readFile('ui/workspace-editor.js', 'utf8');
  assert.match(html, /id="wsp-show-code"[^>]*aria-pressed=/);
  assert.match(html, /id="wsp-show-preview"[^>]*aria-pressed=/);
  assert.match(editor, /function wspChoosePane\(tab\)/);
  assert.match(editor, /wspChoosePane\("edit"\)/);
  assert.match(editor, /wspChoosePane\("preview"\)/);
  assert.doesNotMatch(adorn, /Token bands|sem-band-|sem-panel|editorAttach/);
  assert.doesNotMatch(editorCss, /sem-band-|sem-identity|text-decoration-style|sem-panel|semantic-global-dock/);
});

test('chat history rail is hideable and GitHub sync guards branch and pull conflicts', async () => {
  const library = await readFile('ui/library.js', 'utf8');
  assert.match(html, /id="chat-rail"[^>]*hidden/);
  assert.match(html, /id="chat-rail-toggle"[^>]*aria-controls="chat-rail"/);
  assert.match(library, /store\.set\("chat\.rail", open\)/);
  assert.match(html, /id="gh-branches"/);
  assert.match(html, /id="gh-message"/);
  assert.match(library, /\/branches\?per_page=100/);
  assert.match(library, /confirm\(`\$\{conflicts\} existing local file/);
});

test('message timestamps admit only representable integer dates', async () => {
  const context = vm.createContext({});
  vm.runInContext(await readFile('ui/preferences.js', 'utf8'), context);
  for (const value of [null, '1', -1, 1.5, 8640000000000001]) {
    assert.equal(vm.runInContext(`messageCreated({ _m: { created: ${JSON.stringify(value)} } })`, context), null);
  }
  for (const value of [0, 1, 8640000000000000]) {
    assert.equal(vm.runInContext(`messageCreated({ _m: { created: ${value} } })`, context), value);
  }
  assert.equal(vm.runInContext('messageCreated(null)', context), null);
});
