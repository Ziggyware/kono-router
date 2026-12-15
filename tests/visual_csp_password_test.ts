// Blank-output verification + CSP on-load exceptions + password username.
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { buildGate, modernAudit } from "../toolbox/testing.ts";
import { workspaceSigFor } from "../toolbox/project.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
// deno-lint-ignore no-explicit-any
async function run(name: string, args: unknown, caps: Record<string, unknown>, admin = false): Promise<any> {
  const exec = await executeTool(name, args, { caps, admin });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = (p: string) => ({ namespace: `${p}_${crypto.randomUUID().slice(0, 8)}` });

Deno.test("preview CSP: sbxWrap relaxes the srcdoc copy so on-load inline scripts and data images run", async () => {
  const src = await Deno.readTextFile(new URL("../ui/studio-transpile.js", import.meta.url));
  const fn = src.slice(src.indexOf("function sbxRelaxCspForPreview"), src.indexOf("// ---- multi-file assembly"));
  // deno-lint-ignore no-explicit-any
  const sbxWrap = new Function("SBX_BRIDGE", `${fn}; return sbxWrap;`)("<script>/*bridge*/</script>") as (s: string) => string;
  const doc = sbxWrap(`<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; object-src 'none'; base-uri 'self'"><link rel="icon" href="data:image/svg+xml,<svg/>"></head><body><h1>Hi</h1><script>document.title="ran"</script></body></html>`);
  assert(/script-src 'self' 'unsafe-inline'/.test(doc), doc);
  assert(/img-src 'self' data: blob:/.test(doc), doc);
  assert(/style-src 'self' 'unsafe-inline'/.test(doc), doc);
  assert(/object-src 'none'/.test(doc) && /base-uri 'self'/.test(doc), "unrelated directives kept: " + doc);
  assert(doc.includes("/*bridge*/"), "bridge injected");
  // No CSP meta: untouched apart from the bridge.
  assert(!sbxWrap("<html><head></head><body>x</body></html>").includes("Content-Security-Policy"), "no CSP invented");
});

Deno.test("modern audit: CSP blocking own inline script/data image and password without username fail", () => {
  const a = modernAudit(new Map([["index.html", `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>App</title><meta http-equiv="Content-Security-Policy" content="default-src 'self'"><link rel="icon" href="data:image/svg+xml,<svg/>"><style>body{color:#111}</style></head><body><header><h1>App</h1></header><main><form><label>Password <input type="password" autocomplete="current-password"></label><button>Go</button></form></main><footer>x</footer><script>document.title="ran"</script></body></html>`]]));
  const ids = a.findings.map((f) => f.id);
  for (const id of ["csp-inline-script", "csp-data-image", "csp-inline-style", "password-username"]) {
    assert(ids.includes(id), `missing ${id}: ${ids.join(",")}`);
  }
  const ok = modernAudit(new Map([["index.html", `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>App</title><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:"><link rel="icon" href="data:image/svg+xml,<svg/>"><style>body{color:#111}</style></head><body><header><h1>App</h1></header><main><form><input type="text" name="username" autocomplete="username" hidden><label>Password <input type="password" autocomplete="current-password"></label><button>Go</button></form></main><footer>x</footer><script>document.title="ran"</script></body></html>`]]));
  const okIds = ok.findings.map((f) => f.id);
  for (const id of ["csp-inline-script", "csp-data-image", "csp-inline-style", "password-username"]) {
    assert(!okIds.includes(id), `unexpected ${id}`);
  }
});

Deno.test("index: every password form has a username field", async () => {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const forms = [...html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/gi)].map((m) => m[1]);
  const pw = forms.filter((f) => /type="password"/.test(f));
  assert(pw.length >= 5, `password forms: ${pw.length}`);
  for (const f of pw) assert(/autocomplete="username"/.test(f), "password form without username field");
});

Deno.test("gate + app_debug: completely black/white output blocks sign-off until visual ok", async () => {
  const caps = ns("visual_blank");
  const start = await workspaceSigFor(caps);
  await run("fs_write", { path: "index.html", content: "<!doctype html><html><head><title>x</title></head><body style='background:#000'></body></html>" }, caps);
  await run("task", { op: "add", title: "build", status: "done" }, caps);
  const sig = await workspaceSigFor(caps);
  await run("app_report", { sig, page: "index.html", errors: [], visual: { verdict: "blank-black", visible_elements: 0, text_chars: 0, media: 0, canvas_painted: 0, canvas_unknown: 0, colors: ["0,0,0"] } }, caps, true);
  let g = await buildGate(caps, { startSig: start, modern: false, review: false });
  assert(!g.done && /completely black/.test(g.message!) && /visual\.verdict/.test(g.message!), String(g.message));
  const dbg = await run("app_debug", { wait_ms: 0, static: false }, caps);
  assert(dbg.ok === false && dbg.runtime.visual.verdict === "blank-black" && /completely black/.test(dbg.next), JSON.stringify(dbg));
  await run("app_report", { sig, page: "index.html", errors: [], visual: { verdict: "blank-white", visible_elements: 0, text_chars: 0, media: 0, canvas_painted: 0, canvas_unknown: 0, colors: ["255,255,255"] } }, caps, true);
  g = await buildGate(caps, { startSig: start, modern: false, review: false });
  assert(!g.done && /completely white/.test(g.message!), String(g.message));
  await run("app_report", { sig, page: "index.html", errors: [], visual: { verdict: "ok", visible_elements: 4, text_chars: 20, media: 0, canvas_painted: 0, canvas_unknown: 0, colors: ["0,0,0", "255,255,255"] } }, caps, true);
  g = await buildGate(caps, { startSig: start, modern: false, review: false });
  assert(g.done, String(g.message));
});
