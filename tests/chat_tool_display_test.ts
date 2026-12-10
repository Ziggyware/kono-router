import { toolRoundDisplay } from "../routes/chat/tool-display.ts";
import type { ToolRoundOutcome } from "../routes/chat-dispatch.ts";
function assert(ok: unknown): asserts ok { if (!ok) throw new Error("assertion failed"); }
Deno.test("tool display joins actual results by id, preserves errors and assistant messages", () => {
  const outcome: ToolRoundOutcome = {
    loop: true,
    executed: [ { id: "read", name: "fs_read", ok: true, ms: 10, repaired: false }, { id: "bad", name: "fs_read", ok: false, ms: 20, repaired: false, error: "not found" } ],
    messages: [ { role: "tool", tool_call_id: "bad", content: '{"error":"not found"}' }, { role: "tool", tool_call_id: "read", content: '{"content":"actual file text"}' } ],
  };
  const before = JSON.stringify(outcome);
  const entries = toolRoundDisplay(outcome, [{ id: "read", function: { name: "fs_read", arguments: '{"path":"index.html"}' } }], "I will inspect the file.");
  assert(entries[0].result === '{"content":"actual file text"}' && entries[0].assistant_content === "I will inspect the file.");
  assert(entries[0].arguments === '{"path":"index.html"}' && entries[1].error === "not found");
  assert(!entries[1].assistant_content && JSON.stringify(outcome) === before);
});
Deno.test("display truncates large results with explicit markers without truncating model messages", () => {
  const outcome: ToolRoundOutcome = { loop: true, executed: [], messages: [] };
  for (let i = 0; i < 6; i++) {
    outcome.executed.push({ id: String(i), name: "fs_read", ok: true, ms: 1, repaired: false });
    outcome.messages.push({ role: "tool", tool_call_id: String(i), content: "x".repeat(5000) });
  }
  const entries = toolRoundDisplay(outcome, [], "a".repeat(9000));
  assert(entries.every((entry) => entry.result_truncated));
  assert(entries.reduce((sum, entry) => sum + (entry.result?.length ?? 0), 0) === 16000);
  assert(entries[0].assistant_truncated && entries[0].assistant_content!.length === 8000);
  assert(String(outcome.messages[0].content).length === 5000);
});
Deno.test("chat tool rendering shows escaped responses and assistant messages, including empty results", async () => {
  const source = await Deno.readTextFile("ui/chat-render.js");
  const start = source.indexOf("  const executed =");
  const end = source.indexOf("  const foot =", start);
  const render = new Function("k", "tc", "esc", "ms", "renderToolDiffHtml", source.slice(start, end));
  const tc = { html: "", insertAdjacentHTML(_where: string, html: string) { this.html += html; } };
  const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  render({ executed: [ { name: "fs_read", round: 1, ok: true, result: '<img src=x onerror=alert(1)>', assistant_content: '<script>bad()</script>', result_truncated: true }, { name: "empty", ok: true, result: "" } ] }, tc, esc, () => "1ms", () => "");
  assert(tc.html.includes("Response · truncated") && tc.html.includes("Assistant · round 1") && tc.html.includes("(empty response)"));
  assert(!tc.html.includes("<img") && !tc.html.includes("<script>"));
  assert(source.includes('<div class="tcalls"></div><div class="md"></div>'));
});
Deno.test("local tool output preferences hide content and bound expanded or collapsed responses", async () => {
  const source = await Deno.readTextFile('ui/chat-render.js');
  const start = source.indexOf('  const executed ='), end = source.indexOf('  const foot =', start);
  const render = new Function('preferences','k','tc','esc','ms','renderToolDiffHtml',source.slice(start,end));
  const tc={html:'',insertAdjacentHTML(_where:string,html:string){this.html+=html;}};
  render({toolOutputChars:0},{executed:[{name:'fs_read',ok:true,result:'PRIVATE'}]},tc,String,()=>'',()=> '');
  assert(tc.html.includes('Response hidden') && !tc.html.includes('PRIVATE'));
  tc.html='';
  render({toolOutputChars:3,toolOutputExpanded:false},{executed:[{name:'fs_read',ok:true,result:'abcdef'}]},tc,String,()=>'',()=> '');
  assert(tc.html.includes('Response · truncated') && tc.html.includes('abc') && !tc.html.includes('abcdef'));
  assert(tc.html.includes('<details class="tc-result">'));
});
