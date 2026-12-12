function assert(ok: unknown, message = 'assertion failed'): asserts ok { if (!ok) throw new Error(message); }
const ui = await Deno.readTextFile('ui/chat-complete.js');
const helpers = new Function(`${ui.slice(0, ui.indexOf('// ---- completion ----'))}; return { chatAppendAt, chatDeadlineError };`)();
Deno.test('continuation appends at UTF-8 byte offset without trimming or adding separators', () => {
  const prefix = 'hello 🌍\n```js\nconst café = "';
  const suffix = 'ok";\n```';
  const bytes = new TextEncoder().encode(prefix).length;
  assert(helpers.chatAppendAt(prefix, suffix, bytes) === prefix + suffix);
  let rejected = false;
  try { helpers.chatAppendAt(prefix, suffix, prefix.length); } catch { rejected = true; }
  assert(rejected, 'UTF-16 length is not a UTF-8 byte offset');
  assert(helpers.chatDeadlineError('504 Request deadline exceeded.'));
  assert(helpers.chatDeadlineError("UPSTREAM_ERR: The response exceeded the gateway's time limit and was cut off."), 'gateway time-limit salvage');
  assert(helpers.chatDeadlineError('stream exceeded overall deadline 120s'), 'external overall-deadline phrasing auto-continues');
  assert(helpers.chatDeadlineError('TIMEOUT_GLOBAL: 900000ms total request deadline'));
  assert(!helpers.chatDeadlineError('Request cancelled.'));
});
Deno.test('UI SSE streams split CRLF and unicode before EOF and cancels at DONE', async () => {
  const core = await Deno.readTextFile('ui/core.js');
  const start = core.indexOf('async function* sse(');
  const sse = new Function(`${core.slice(start)}; return sse;`)();
  const encoder = new TextEncoder();
  const bytes = encoder.encode('data: {"choices":[{"delta":{"content":"🌍"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(c) { for (const byte of bytes) c.enqueue(new Uint8Array([byte])); },
    cancel() { cancelled = true; },
  }));
  const events = [];
  for await (const event of sse(response, new AbortController().signal)) events.push(event);
  assert(events.length === 2 && JSON.parse(events[0].data).choices[0].delta.content === '🌍');
  assert(cancelled, 'DONE must cancel even when upstream does not close');
});
Deno.test('deadline recovery is bounded, cancellation-aware and does not replay tools', () => {
  assert(ui.includes('preferences.deadlineContinuations ?? 2') && ui.includes('controller.signal.aborted || epoch !== chatGeneration'));
  assert(ui.includes('tools: [], kono_tools: false, kono_builder: false, tool_choice: "none", kono_gate: "off"'));
  assert(ui.includes('m.tool_calls?.length || k.executed?.length') && ui.includes('(idleResume && hasTools)') && ui.includes('epoch !== chatGeneration ||'));
  assert(ui.includes('const pendingTools') && ui.includes('(deadlineResume && pendingTools)'), 'gateway/deadline salvage allows executed tools but not pending ones');
});
Deno.test('length-truncated replies continue in place; server never forces reasoning down', async () => {
  assert(ui.includes('k.finish === "length"') && ui.includes('lengthContinuations'));
  assert(ui.includes('Output limit reached; continuing'));
  const setup = await Deno.readTextFile('routes/chat/setup.ts');
  assert(!setup.includes('reasoning_effort = "low"'), 'workspace codegen must not force reasoning_effort=low');
  assert(setup.includes('completionOptions.temperature === undefined'), 'bandit temperature delta must not override an explicit user temperature');
});

Deno.test('system activity renders as expandable timeline with all phases', async () => {
  const render = await Deno.readTextFile('ui/chat-render.js');
  assert(render.includes("document.createElement('details')") && render.includes("communications.className = 'chat-communications'"), 'timeline is a details element');
  assert(render.includes('System activity ·'), 'summary names the phase count');
  assert(render.includes('events.map(event =>'), 'all recorded phases listed, not just the last eight');
  assert(render.includes('communications.dataset.touched'), 'manual toggle is remembered');
  const deadlines = await Deno.readTextFile('ui/chat-deadlines.js');
  assert(deadlines.includes('log.length > 200'), 'phase history retained up to 200 entries');
});
