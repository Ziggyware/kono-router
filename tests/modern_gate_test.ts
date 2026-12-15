// Dec 2026 modern-standards sign-off: non-erroring is not complete.
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { buildGate, modernAudit } from "../toolbox/testing.ts";
import { workspaceSigFor } from "../toolbox/project.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
// deno-lint-ignore no-explicit-any
async function run(name: string, args: unknown, caps: Record<string, unknown>): Promise<any> {
  const exec = await executeTool(name, args, { caps });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = (p: string) => ({ namespace: `${p}_${crypto.randomUUID().slice(0, 8)}` });

const MODERN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="A modern counter application for testing.">
<meta name="theme-color" content="#0b1020"><meta name="referrer" content="strict-origin-when-cross-origin"><meta property="og:title" content="Counter"><meta property="og:description" content="A modern counter application."><link rel="manifest" href="data:application/manifest+json,{}"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'"><link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>">
<title>Counter</title><link rel="stylesheet" href="style.css"></head>
<body><header><h1>Counter</h1><nav><a href="https://example.com" target="_blank" rel="noopener noreferrer">Docs</a></nav></header>
<main><label for="name">Name</label><input id="name" autocomplete="name"><button id="add">Add</button><p id="out" aria-live="polite"></p></main>
<footer>Counter</footer><script type="module" src="app.js"></script></body></html>`;
const MODERN_CSS = `*,*::before,*::after{box-sizing:border-box}
body{margin:0;font-family:system-ui,sans-serif;color-scheme:light dark;line-height:1.5}
main{width:100%;max-width:60rem;margin:auto;padding:clamp(.5rem,2vw,2rem)}
button{transition:background .15s ease}:focus-visible{outline:2px solid currentColor;outline-offset:2px}
@media (max-width:40rem){main{padding:.5rem}}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}
@media (prefers-reduced-motion:reduce){*{transition:none}}
@media (forced-colors:active){button{border:1px solid ButtonText}}
@media print{header,footer{display:none}}`;
const MODERN_JS = `const out = document.querySelector("#out");
const report = (e) => { out.textContent = "Error — retry"; };
window.addEventListener("error", report);
window.addEventListener("unhandledrejection", report);
window.addEventListener("offline", () => { out.textContent = "Offline — retry when reconnected"; });
const fmt = new Intl.NumberFormat();
document.querySelector("#add").addEventListener("click", async () => {
  out.textContent = "Loading…";
  try {
    const res = await fetch("/api/count", { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(String(res.status));
    out.textContent = fmt.format((await res.json()).count);
  } catch { out.textContent = "Error — retry"; }
});`;

Deno.test("modern audit: a Dec 2026 app passes sign-off", () => {
  const a = modernAudit(new Map([["index.html", MODERN_HTML], ["style.css", MODERN_CSS], ["app.js", MODERN_JS]]));
  assert(a.applicable && a.findings.length === 0 && a.score === 100, JSON.stringify(a, null, 1));
});

Deno.test("modern audit: a working-but-dated app fails with named fixes", () => {
  const a = modernAudit(new Map([
    ["index.html", `<html><head><title>x</title></head><body><div onclick="go()"><img src="http://x.test/a.png"><input placeholder="name"><button></button></div><script src="app.js"></script></body></html>`],
    ["app.js", `var n = 0; console.log(n); alert("hi"); el.innerHTML = \`<b>\${n}</b>\`; fetch("/api");`],
  ]));
  const ids = a.findings.map((f) => f.id);
  for (const id of ["image-dimensions", "doctype", "lang", "charset", "viewport", "landmarks", "h1", "img-alt", "labels", "button-names", "no-inline-handlers", "https-resources", "nonblocking-scripts", "styled", "responsive-css", "focus-visible", "color-scheme", "no-var", "no-alert", "safe-innerhtml", "no-console-log", "fetch-errors", "ux-states"]) {
    assert(ids.includes(id), `missing finding ${id}: ${ids.join(",")}`);
  }
  assert(a.score < 50 && a.findings.every((f) => f.fix.length > 10), JSON.stringify(a.findings));
});

Deno.test("modern audit: non-web workspaces are not held to the web checklist", () => {
  const a = modernAudit(new Map([["lib.ts", "export const x = 1;"]]));
  assert(!a.applicable && a.findings.length === 0, JSON.stringify(a));
});

Deno.test("build gate: clean+tasked but dated app is sent back; modern app signs off", async () => {
  const caps = ns("modern_gate");
  const start = await workspaceSigFor(caps);
  await run("fs_write", { path: "index.html", content: "<p>hi</p><script>var x = 1;</script>" }, caps);
  const t = await run("task", { op: "add", title: "build app", status: "done" }, caps);
  assert(t.added.id, JSON.stringify(t));
  let g = await buildGate(caps, { startSig: start });
  assert(!g.done && /\[modern gate\] Dec 2026 sign-off checklist/.test(g.message!), String(g.message));
  assert(/doctype/.test(g.message!) && /viewport/.test(g.message!), String(g.message));
  const modern = g.summary.modern as { score: number; findings: string[] };
  assert(modern.score < 100 && modern.findings.includes("doctype"), JSON.stringify(g.summary));
  // Sub-agents do not sign off; the lead does.
  assert((await buildGate(caps, { startSig: start, modern: false, review: false })).done, "modern:false exempts sub-agents");
  // ws_check surfaces the same verdict before the gate.
  const check = await run("ws_check", {}, caps);
  assert(check.modern && check.modern.signoff === false && check.modern.findings.length > 0, JSON.stringify(check.modern));
  await run("fs_write", { path: "index.html", content: MODERN_HTML }, caps);
  await run("fs_write", { path: "style.css", content: MODERN_CSS }, caps);
  await run("fs_write", { path: "app.js", content: MODERN_JS }, caps);
  g = await buildGate(caps, { startSig: start });
  assert(!g.done && /\[section review\]/.test(g.message!), "modern pass still owes section review: " + String(g.message));
  g = await buildGate(caps, { startSig: start });
  assert(g.done, String(g.message));
  assert((g.summary.modern as { score: number }).score === 100, JSON.stringify(g.summary));
});
