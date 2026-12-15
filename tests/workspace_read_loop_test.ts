import { contentId } from '../toolbox/util.ts';
function assert(ok: unknown, message='assertion failed'): asserts ok { if (!ok) throw new Error(message); }
const helper = await Deno.readTextFile('ui/workspace-read.js');
const preview = await Deno.readTextFile('ui/workspace-preview.js');
const fetcher = preview.slice(preview.indexOf('async function wspFetch('),preview.indexOf('\nfunction wspEntry('));
function makeHarness(read: (args:any)=>Promise<any>) {
  let session='one', endpoint='https://router.example', requests=0;
  const wsp={cache:new Map()};
  const api = new Function('wsExec','req','sessionId','creds','wsp','wspSig',helper+'\n'+fetcher+'; return {wsReadFull,wspFetch,flights:wsReadFlights,failures:wsReadFailures};')(
    (_name:string,args:any)=>read(args),
    async (_url:string, options:any)=>{ requests++;return {results:await Promise.all(options.body.calls.map(async (c:any)=>({ok:true,result:await read(c.arguments)})))}; },
    ()=>session,()=>({url:endpoint}),wsp,(f:any)=>`${f.bytes}:${f.mtime||''}`,
  );
  return {...api,wsp,requests:()=>requests,session:(v:string)=>session=v,endpoint:(v:string)=>endpoint=v};
}
async function fixture(bytes:Uint8Array,binary=false) {
  const sha=await contentId(bytes);
  return (args:any)=>{
    const start=args.byte_offset,end=Math.min(bytes.length,start+args.byte_length);
    if(args.expect_sha256) assert(args.expect_sha256===sha,'continuation lost expected hash');
    let raw='';for(const b of bytes.subarray(start,end))raw+=String.fromCharCode(b);
    return {path:args.path,bytes:bytes.length,sha256:sha,binary,mtime:'unchanged',mime:'text/plain',encoding:'base64',content:btoa(raw),start_byte:start,end_byte:end,range_bytes:end-start,next_byte_offset:end<bytes.length?end:null,truncated:end<bytes.length};
  };
}
Deno.test('full reads concatenate exact bytes and share one in-flight sequence',async()=>{
  const text='x'.repeat(16383)+'🌍\r\ncafé'.repeat(5000);
  const bytes=new TextEncoder().encode(text), page=await fixture(bytes);
  const offsets:number[]=[];
  const h=makeHarness(async(args)=>{offsets.push(args.byte_offset);return page(args);});
  const [a,b]=await Promise.all([h.wsReadFull('file.txt'),h.wsReadFull('file.txt')]);
  assert(a===b && a.content===text && !a.truncated);
  assert(offsets.length===Math.ceil(bytes.length/16384)&&new Set(offsets).size===offsets.length);
  assert(h.flights.size===0);
  await h.wsReadFull('file.txt');
  assert(offsets.length===2*Math.ceil(bytes.length/16384),'later explicit reads must stay fresh');
});
Deno.test('truncated or non-advancing pages fail once instead of repeating the first page',async()=>{
  const page=await fixture(new TextEncoder().encode('hello'));
  for(const bad of [{truncated:true,preview:'too large'}, {...page({path:'x',byte_offset:0,byte_length:16384}),content:'aA=='}, {...page({path:'x',byte_offset:0,byte_length:16384}),next_byte_offset:0}]) {
    let reads=0;const h=makeHarness(async()=>{reads++;return bad;});
    let failed=false;try{await h.wsReadFull('x');}catch{failed=true;}
    assert(failed&&reads===1&&h.flights.size===0);
  }
});
Deno.test('overlapping preview consumers reuse batched first pages and do not refetch unchanged cached files',async()=>{
  const bytes=new TextEncoder().encode('abc🌍'.repeat(6000)),page=await fixture(bytes);
  const offsets:number[]=[];const h=makeHarness(async(args)=>{offsets.push(args.byte_offset);return page(args);});
  const files=[{path:'x',bytes:bytes.length,mtime:'unchanged'}];
  await Promise.all([h.wspFetch(files),h.wspFetch(files)]);
  assert(h.requests()===1&&offsets.length===Math.ceil(bytes.length/16384));
  await h.wspFetch(files);assert(h.requests()===1);
  assert(h.wsp.cache.get('x').content==='abc🌍'.repeat(6000));
});
Deno.test('failed preview reads are not automatically retried until version changes or explicit reload',async()=>{
  const h=makeHarness(async()=>({truncated:true,preview:'too large'}));
  const files=[{path:'x',bytes:10,mtime:'old'}];
  for(let i=0;i<3;i++)try{await h.wspFetch(files);}catch{ /* UI reports the cached failure */ }
  assert(h.requests()===1);
  try{await h.wspFetch([{...files[0],mtime:'new'}]);}catch{ /* new file version allows one new attempt */ }
  assert(h.requests()===2);
  h.failures.clear();try{await h.wspFetch(files);}catch{ /* explicit retry */ }
  assert(h.requests()===3);
});
Deno.test('file changed during read retries fresh; persistent change and session change still abort',async()=>{
  const bytes=new TextEncoder().encode('x'.repeat(20000)),page=await fixture(bytes);
  // Transient: second page of the first attempt reports a new hash
  // (file written mid-read); the retry reads one consistent snapshot.
  let count=0;const h=makeHarness(async(args)=>{const p=page(args);if(count++===1)p.sha256='changed';return p;});
  const recovered=await h.wsReadFull('x');
  assert(recovered.content==='x'.repeat(20000)&&h.flights.size===0,'changed-during-read recovered by fresh retry');
  // Persistent: every attempt changes -> error after bounded retries.
  let count2=0;const h2=makeHarness(async(args)=>{const p=page(args);if(args.byte_offset>0)p.sha256='changed'+count2++;return p;});
  let failed=false;try{await h2.wsReadFull('x');}catch{failed=true;}assert(failed&&h2.flights.size===0);
  let resolve!:(v:any)=>void;const later=makeHarness(()=>new Promise(r=>resolve=r));
  const work=later.wsReadFull('x');later.session('two');resolve(page({path:'x',byte_offset:0,byte_length:16384}));
  failed=false;try{await work;}catch{failed=true;}assert(failed&&later.wsp.cache.size===0);
});
Deno.test('binary files and empty files complete without line or base64 concatenation damage',async()=>{
  for(const bytes of [new Uint8Array([0,255,1,128]),new Uint8Array()]) {
    const page=await fixture(bytes,true),h=makeHarness(async(args)=>page(args));
    const result=await h.wsReadFull('x');
    assert(result.binary&&atob(result.content).length===bytes.length);
  }
});
Deno.test('20 full byte reads preserve the UTF-8 BOM instead of silently dropping it',async()=>{
  const text='\ufeff{"name":"todo-ai-app"}',page=await fixture(new TextEncoder().encode(text));
  const h=makeHarness(async(args)=>page(args));
  assert((await h.wsReadFull('package.json')).content===text);
});
