import { executeTool, parseToolArguments, validateJson } from '../tools.ts';
import { MAX_DEPTH } from '../schema/helpers.ts';
function assert(ok: unknown, message='assertion failed'): asserts ok { if (!ok) throw new Error(message); }
const object = {type:'object',required:['value'],properties:{value:{type:'string'}},additionalProperties:false};
function wrap(value: unknown, count: number): unknown { for(let i=0;i<count;i++) value=JSON.stringify(value); return value; }
Deno.test('JSON object strings decode at root, nested fields and array items across provider wrappers', () => {
  for(const count of [1,2,3,4,6]) {
    const input={nested:wrap({value:'text'},count),items:[wrap({value:'array text'},count)]};
    const before=JSON.stringify(input);
    const parsed=parseToolArguments(input,{type:'object',required:['nested','items'],properties:{nested:object,items:{type:'array',items:object}},additionalProperties:false});
    assert(parsed.ok,JSON.stringify(parsed.issues));
    const result=parsed.value as {nested:{value:string};items:Array<{value:string}>};
    assert(result.nested.value==='text'&&result.items[0].value==='array text');
    assert(parsed.repaired && JSON.stringify(input)===before);
    assert(parseToolArguments(wrap({value:'root'},count),object).ok);
  }
});
Deno.test('object decoding preserves strict validation, ordinary strings and invalid payload rejection', () => {
  assert(!validateJson('{"value":"text"}',object,{coerce:false}).ok);
  for(const text of ['not JSON','{broken','null','42','true','[1,2]']) {
    assert(!validateJson(text,object,{coerce:true}).ok,text);
  }
  const literal='{"value":"keep this text"}';
  assert(validateJson(literal,{type:'string'},{coerce:true}).value===literal);
  assert(!validateJson(wrap({other:'missing required field'},4),object,{coerce:true}).ok);
  // A deliberately tiny depth budget still bounds nested object validation.
  assert(!validateJson('{"value":{"deep":{}}}',{type:'object',properties:{value:{type:'object',properties:{deep:{type:'object'}}}}},{coerce:true,maxDepth:1}).ok);
  assert(MAX_DEPTH===24);
});
Deno.test('file patch executes JSON-stringified edit objects instead of returning expected object got string', async () => {
  const caps={namespace:'object-string-'+crypto.randomUUID()};
  assert((await executeTool('fs_write',{path:'notes.txt',content:'before'},{caps})).ok);
  const patch=await executeTool('fs_update',{path:'notes.txt',edits:[wrap({old:'before',new:'after'},4)]},{caps});
  assert(patch.ok,JSON.stringify(patch));
  const read=await executeTool('fs_read',{path:'notes.txt'},{caps});
  assert(read.ok && (read.result as {content:string}).content==='after');
});
