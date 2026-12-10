import { executeTool } from '../tools.ts';
import { executeOwnedToolCalls } from '../routes/chat-dispatch.ts';
import { runtimeSettingsSnapshot, updateRuntimeSettings } from '../engine/runtime-settings.ts';
function assert(ok:unknown,message='assertion failed'): asserts ok {if(!ok)throw new Error(message);}
Deno.test('agent read-loop detection counts fresh identical results, not request IDs or alias spelling',async()=>{
  const caps={namespace:'read-loop-'+crypto.randomUUID()},signal=new AbortController().signal;
  assert((await executeTool('fs_write',{path:'notes.txt',content:'one\ntwo'},{caps})).ok);
  const read=async(id:string,name='fs_read',args:unknown={path:'notes.txt'})=>executeOwnedToolCalls([{id,name,arguments:args}],{caps,signal});
  assert(!(await read('a')).readLoop);
  assert(!(await read('b','read_file')).readLoop);
  assert((await read('c')).readLoop,'third identical read round should stop');
  // Another client can change files without touching the request guard's world counter.
  assert((await executeTool('fs_write',{path:'notes.txt',content:'changed\ntwo'},{caps})).ok);
  const changed=await read('d');assert(!changed.readLoop&&String(changed.messages[0].content).includes('changed'));
  assert(!(await read('e','fs_read',{path:'notes.txt',offset:2,limit:1})).readLoop,'different range is progress');
  assert(!(await read('f')).readLoop);
  const fresh=await executeOwnedToolCalls([{id:'new',name:'fs_read',arguments:{path:'notes.txt'}}],{caps,signal:new AbortController().signal});
  assert(!fresh.readLoop,'new requests must not inherit loop counts');
});
Deno.test('intervening work resets the read loop, and threshold is configurable',async()=>{
  const caps={namespace:'read-reset-'+crypto.randomUUID()},signal=new AbortController().signal;
  const key='KONO_CHAT_REPEAT_READ_ROUNDS';
  const update=(value:number|null)=>updateRuntimeSettings({revision:runtimeSettingsSnapshot().revision,values:{[key]:value}});
  const call=(name:string,args:unknown)=>executeOwnedToolCalls([{id:crypto.randomUUID(),name,arguments:args}],{caps,signal});
  try {
    update(2);
    await call('fs_write',{path:'x',content:'text'});
    assert(!(await call('fs_read',{path:'x'})).readLoop);
    assert((await call('fs_read',{path:'x'})).readLoop);
    await call('calculate',{expression:'2+2'});
    assert(!(await call('fs_read',{path:'x'})).readLoop);
  }finally{update(null);}
});
