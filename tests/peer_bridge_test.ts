import { executeTool } from "../tools.ts";
import { parsePeerConfig } from "../toolbox/peers.ts";
function assert(v:unknown, message:string):asserts v { if (!v) throw new Error(message); }
Deno.test("peer config allows only explicit endpoints and token env names", () => {
  const p=parsePeerConfig('[{"name":"local","protocol":"mcp","url":"http://127.0.0.1:3000/mcp"}]');
  assert(p[0].url === "http://127.0.0.1:3000/mcp", "operator may explicitly configure local peer");
  for (const raw of ['{}','[{"name":"bad","protocol":"mcp","url":"http://x:y@example.com"}]','[{"name":"bad","protocol":"mcp","url":"https://example.com/?token=x"}]','[{"name":"bad","protocol":"mcp","url":"https://example.com","token_env":"SECRET"}]','[{"name":"a","protocol":"mcp","url":"https://example.com"},{"name":"a","protocol":"a2a","url":"https://example.com"}]']) {
    let failed=false; try { parsePeerConfig(raw); } catch {failed=true;} assert(failed,"invalid config rejected");
  }
});
Deno.test("admin peer bridge uses configured endpoint and verifies RPC identity", async () => {
  const prev=Deno.env.get("KONO_PROTOCOL_PEERS"), oldToken=Deno.env.get("KONO_PEER_TOKEN_TEST");
  Deno.env.set("KONO_PROTOCOL_PEERS",JSON.stringify([{name:"example",protocol:"mcp",url:"https://peer.example/mcp",token_env:"KONO_PEER_TOKEN_TEST"}]));
  Deno.env.set("KONO_PEER_TOKEN_TEST","unit-test-secret");
  try {
    let called=0;
    const fetchStub:typeof fetch = async (url,init) => {
      called++; assert(String(url)==="https://peer.example/mcp","configured URL");
      assert(init?.redirect==="manual", "redirects disabled");
      assert(new Headers(init?.headers).get("authorization")==="Bearer unit-test-secret","configured token");
      const req=JSON.parse(String(init?.body));
      return new Response(JSON.stringify({jsonrpc:"2.0",id:req.id,result:{tools:[]}}),{headers:{"content-type":"application/json"}});
    };
    const denied=await executeTool("peer_rpc",{peer:"example",method:"tools/list",params:{}},{caps:{fetch:fetchStub}});
    assert(!denied.ok && denied.code==="ADMIN_REQUIRED" && called===0,"non-admin blocked");
    const ok=await executeTool("peer_rpc",{peer:"example",method:"tools/list",params:{}},{admin:true,caps:{fetch:fetchStub}});
    assert(ok.ok && Number(called)===1,"admin request executed");
    assert(!JSON.stringify(ok).includes("unit-test-secret"),"token not returned");
    const wrong=await executeTool("peer_rpc",{peer:"example",method:"tasks/get",params:{}},{admin:true,caps:{fetch:fetchStub}});
    assert(!wrong.ok && Number(called)===1,"cross-protocol method blocked");
    const mismatch:typeof fetch=async()=>new Response(JSON.stringify({jsonrpc:"2.0",id:"wrong",result:{}}),{headers:{"content-type":"application/json"}});
    const bad=await executeTool("peer_rpc",{peer:"example",method:"tools/list",params:{}},{admin:true,caps:{fetch:mismatch}});
    assert(!bad.ok,"mismatched id rejected");
    const redir:typeof fetch=async()=>new Response(null,{status:302,headers:{location:"https://other.example"}});
    const redirected=await executeTool("peer_rpc",{peer:"example",method:"tools/list",params:{}},{admin:true,caps:{fetch:redir}});
    assert(!redirected.ok,"redirect rejected");
  } finally {
    if (prev === undefined) Deno.env.delete("KONO_PROTOCOL_PEERS"); else Deno.env.set("KONO_PROTOCOL_PEERS",prev);
    if (oldToken === undefined) Deno.env.delete("KONO_PEER_TOKEN_TEST"); else Deno.env.set("KONO_PEER_TOKEN_TEST",oldToken);
  }
});
Deno.test("configured MCP session initializes, calls, and cleans up even on errors", async () => {
  const old=Deno.env.get("KONO_PROTOCOL_PEERS");
  Deno.env.set("KONO_PROTOCOL_PEERS",JSON.stringify([{name:"stateful",protocol:"mcp",url:"http://127.0.0.1:3040/mcp",mcp_session:true}]));
  try {
    const events:string[]=[];
    const stub:typeof fetch=async (_url,init) => {
      const headers=new Headers(init?.headers);
      if (init?.method === "DELETE") { events.push("DELETE"); assert(headers.get("mcp-session-id")==="session-1","cleanup session"); return new Response(null,{status:204}); }
      const body=JSON.parse(String(init?.body)); events.push(body.method);
      if (body.method === "initialize") return new Response(JSON.stringify({jsonrpc:"2.0",id:body.id,result:{protocolVersion:"2025-03-26"}}),{headers:{"content-type":"application/json","mcp-session-id":"session-1"}});
      assert(headers.get("mcp-session-id")==="session-1","session forwarded only to configured peer");
      if (body.method === "notifications/initialized") { assert(body.id===undefined,"notification has no id"); return new Response(null,{status:202}); }
      return new Response(JSON.stringify({jsonrpc:"2.0",id:body.id,result:{tools:[]}}),{headers:{"content-type":"application/json"}});
    };
    const r=await executeTool("peer_rpc",{peer:"stateful",method:"tools/list",params:{}},{admin:true,caps:{fetch:stub}});
    assert(r.ok, r.ok ? "" : r.error); assert(events.join(",")==="initialize,notifications/initialized,tools/list,DELETE","MCP lifecycle");
    assert(!JSON.stringify(r).includes("session-1"),"session id not exposed");
    let cleaned=false;
    const failure:typeof fetch=async (url,init)=>{
      if(init?.method === "DELETE") {cleaned=true;return new Response(null,{status:204});}
      const body=JSON.parse(String(init?.body));
      if(body.method === "initialize") return new Response(JSON.stringify({jsonrpc:"2.0",id:body.id,result:{protocolVersion:"unsupported"}}),{headers:{"content-type":"application/json","mcp-session-id":"session-1"}});
      return stub(url,init);
    };
    const failed=await executeTool("peer_rpc",{peer:"stateful",method:"tools/list",params:{}},{admin:true,caps:{fetch:failure}});
    assert(!failed.ok && cleaned,"bad negotiation fails and cleans up");
  } finally { if(old===undefined) Deno.env.delete("KONO_PROTOCOL_PEERS"); else Deno.env.set("KONO_PROTOCOL_PEERS",old); }
});
Deno.test('MCP streamable HTTP accepts bounded events and stops at the RPC result',async()=>{
 const old=Deno.env.get('KONO_PROTOCOL_PEERS');Deno.env.set('KONO_PROTOCOL_PEERS',JSON.stringify([{name:'sse',protocol:'mcp',url:'https://peer.example/mcp'}]));
 try {
  let cancelled=false;
  const stub:typeof fetch=(_url,init)=>{
   const id=JSON.parse(String(init?.body)).id;
   const text=`: keepalive\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\n\r\ndata: ${JSON.stringify({jsonrpc:'2.0',id,result:{tools:[]}})}\r\n\r\n`;
   const bytes=new TextEncoder().encode(text);
   return Promise.resolve(new Response(new ReadableStream({start(c){c.enqueue(bytes.slice(0,31));c.enqueue(bytes.slice(31));},cancel(){cancelled=true;}}),{headers:{'content-type':'text/event-stream; charset=utf-8'}}));
  };
  const result=await executeTool('peer_rpc',{peer:'sse',method:'tools/list',params:{}},{admin:true,caps:{fetch:stub}});
  assert(result.ok && cancelled,'SSE parsed and stream closed');
  const wrong:typeof fetch=async()=>new Response('data: {"jsonrpc":"2.0","id":"wrong","result":{}}\n\n',{headers:{'content-type':'text/event-stream'}});
  assert(!(await executeTool('peer_rpc',{peer:'sse',method:'tools/list',params:{}},{admin:true,caps:{fetch:wrong}})).ok,'mismatched id rejected');
  const large:typeof fetch=async()=>new Response('data: '+ 'a'.repeat(256001),{headers:{'content-type':'text/event-stream'}});
  assert(!(await executeTool('peer_rpc',{peer:'sse',method:'tools/list',params:{}},{admin:true,caps:{fetch:large}})).ok,'oversized stream rejected');
 } finally {if(old===undefined)Deno.env.delete('KONO_PROTOCOL_PEERS');else Deno.env.set('KONO_PROTOCOL_PEERS',old);}
});
