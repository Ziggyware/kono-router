import { applyEdits } from "../toolbox/edit.ts";
function assert(ok: unknown, message = "assertion failed"): asserts ok { if (!ok) throw new Error(message); }
Deno.test("literal anchors recover symmetric and mixed line endings without trimming replacement", () => {
  for (const [fileEol, anchorEol] of [["\n","\r\n"],["\r\n","\n"],["\r","\n"]]) {
    const source = `before${fileEol}alpha${fileEol}beta${fileEol}after`;
    const edited = applyEdits(source,[{old:`alpha${anchorEol}beta${anchorEol}`,new:`new${anchorEol}${anchorEol}`}]);
    assert(edited.text === `before${fileEol}new${fileEol}${fileEol}after`,JSON.stringify(edited));
    assert(edited.reports[0].match === "crlf","must use precise EOL matching rather than whitespace/fuzzy fallback");
  }
  const mixed = applyEdits('a\r\nb\nc',[{old:'a\nb\nc',new:'x\ny\nz'}]);
  assert(mixed.text === 'x\r\ny\r\nz',JSON.stringify(mixed));
});
Deno.test("EOL recovery rejects duplicate anchors and supports explicit replace_all", () => {
  const source = 'a\nb\na\nb\n';
  let rejected = false;
  try { applyEdits(source,[{old:'a\r\nb\r\n',new:'c\r\n'}]); } catch { rejected = true; }
  assert(rejected,"ambiguous edits must be refused");
  const result = applyEdits(source,[{old:'a\r\nb\r\n',new:'c\r\n',replace_all:true}]);
  assert(result.text === 'c\nc\n',JSON.stringify(result));
});
Deno.test("reply harvesting includes tiny single-line files and their adjacent filenames", async () => {
  const source = await Deno.readTextFile('ui/workspace-kit-harvest.js');
  const harvest = new Function(`${source.slice(0,source.indexOf('function kitLastAssistantText'))};return wspHarvestBlocks;`)();
  const blocks = harvest('`package.json` (1 line):\n\n```json\n{}\n\n```\n\n`list.json` (1 line):\n\n```json\n[]\n```\n\n```js\nx\n```');
  assert(blocks.length === 3,JSON.stringify(blocks));
  assert(blocks[0].path === 'package.json' && blocks[0].content === '{}\n\n',JSON.stringify(blocks));
  assert(blocks[1].path === 'list.json' && blocks[1].content === '[]\n',JSON.stringify(blocks));
  assert(harvest('```json\n \n```').length === 0,"ignore whitespace-only blocks");
});
