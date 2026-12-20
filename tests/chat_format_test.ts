// deno-lint-ignore-file no-explicit-any
/** Chat format (user Dec 14 03:53 CST): attention budget, not a literal
 *  layout clone. Fixture shaped like his paste: 14 provider attempts
 *  (1 winner), status wall, expanded thinking, raw tool dumps.
 *  Before: 14 stream rows + telemetry wall + open panels.
 *  After: 1 signal row + 1 collapsed failure summary, quiet status,
 *  collapsed thinking/params/result, one-line footer. */
import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

async function loadRows() {
  const dom = new jsdom.JSDOM(
    `<!doctype html><body><article class="msg a"><div class="meta"></div><div class="md"></div></article></body>`,
    { url: "http://localhost/" },
  );
  const src = await Deno.readTextFile(new URL("../ui/chat-stream-rows.js", import.meta.url));
  const api = new Function("document", "CSS", `${src}\nreturn StreamRows;`)(dom.window.document, dom.window.CSS);
  return { dom, api, el: dom.window.document.querySelector("article") };
}

testUi("14 attempts render as winner row + collapsed failure summary", async () => {
  const { dom, api, el } = await loadRows();
  const k: any = {};
  const kinds = ["auth", "bad_request", "credits", "aborted", "auth", "rate_limit",
    "aborted", "wrong_shape", "credits", "rate_limit", "rate_limit", "auth", "credits"];
  kinds.forEach((kind, i) =>
    api.onFrame(k, { type: "stream_attempt", attempt_id: `f${i}`, provider: `prov${i}`, model: "m",
      state: "failed", kind, chars: 0, head: "", tail: "", descriptor: "code" }));
  api.onFrame(k, { type: "stream_attempt", attempt_id: "win", provider: "services_json_kilo_gateway",
    model: "m", state: "winner", chars: 2517, head: "The user", tail: 'rview{"max_bytes": 4096}', descriptor: "code" });
  const m: any = { tool_calls: [{ function: { name: "fs_write", arguments: JSON.stringify({ path: "index.html" }) } }] };
  api.paint(el, m, k);
  eq(el.querySelectorAll(".sr-row").length, 1, "only the winner row is enumerated");
  const summary = el.querySelector(".sr-summary");
  assert(summary, "failure summary exists");
  assert(summary.textContent.includes("13 providers failed"), summary.textContent);
  assert(summary.textContent.includes("auth×3") && summary.textContent.includes("credits×3")
    && summary.textContent.includes("rate_limit×3"), summary.textContent);
  eq(summary.getAttribute("aria-expanded"), "false", "summary collapsed by default");
  assert(el.querySelector(".sr-winner").textContent.includes("index.html:(2517)"), "winner format preserved");
  summary.click();
  eq(el.querySelectorAll(".sr-row").length, 14, "tap expands the full failure list");
  eq(el.querySelector(".sr-summary").getAttribute("aria-expanded"), "true");
  dom.window.close();
});

testUi("quiet status: no deadline/timer/tier wall in the activity line", async () => {
  const deadlines = await Deno.readTextFile(new URL("../ui/chat-deadlines.js", import.meta.url));
  const complete = await Deno.readTextFile(new URL("../ui/chat-complete.js", import.meta.url));
  const head = complete.slice(0, complete.indexOf("function busy("));
  const api = new Function("preferences", "globalThis",
    `${deadlines}\n${head}\nreturn { chatActivityText, chatActivityDetail };`)(
    { deadlineWarningSeconds: 10 }, globalThis);
  const activity = { phase: "Running tools", runState: "running_tools", started: 0,
    progressAt: 90000, signalAt: 90000, buffered: false,
    deadlines: { at: 90000, global_remaining_ms: 1711000, read_idle: null,
      routing: { tier: 1, tier_label: "mode-ranked", tier_remaining_ms: 5000 } } };
  const line = api.chatActivityText(activity, 90000);
  eq(line, "Running tools · 90s");
  assert(!/deadline|timer|Tier|tier left/.test(line), `status wall leaked: ${line}`);
  assert(api.chatActivityDetail(activity, 90000).includes("Request deadline"),
    "telemetry still available in detail/title");
});

testUi("panels clamped by default; mode is a quiet row", async () => {
  const timeline = await Deno.readTextFile(new URL("../ui/chat-render-timeline.js", import.meta.url));
  assert(timeline.includes("tlPanelHtml(kind, data, open = false)"), "panel toggle starts folded by default");
  assert(timeline.includes('data-clamp="${open ? "off" : "on"}"'), "panel body clamps to its 4-line preview, never hidden");
  assert(!timeline.includes('"" : " hidden"'), "no hidden fold left in the timeline");
  assert(timeline.includes("sec-edge"), "clamped panels carry the expand edge");
  assert(timeline.includes("tl-mode-line"), "mode renders as quiet row");
  assert(timeline.includes("interimDup"), "thinking/interim duplication deduped");
  const render = await Deno.readTextFile(new URL("../ui/chat-render.js", import.meta.url));
  assert(render.includes("rsSet(rs, k, false)"), "reasoning clamps by default unless the reader touched it");
  assert(render.includes("foot-model"), "model lives in one-line footer");
  assert(!render.includes('meta.push(`<b title='), "tuple no longer duplicated in header");
});
