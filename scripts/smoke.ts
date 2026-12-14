// Post-deploy smoke: health lite + index + a UI asset must answer.
// Usage: deno run -A scripts/smoke.ts [baseUrl]
const base = Deno.args[0] ?? "https://kono-router.onrender.com";
let fail = 0;
for (const path of ["/health?lite=1", "/", "/ui/cli-hud.js", "/ui/chat-render.js"]) {
  try {
    const r = await fetch(base + path, { signal: AbortSignal.timeout(20000) });
    console.log(`${r.status} ${path}`);
    if (!r.ok) fail++;
    await r.body?.cancel();
  } catch (e) { console.log(`ERR ${path} ${e}`); fail++; }
}
console.log(fail ? `smoke FAILED (${fail})` : "smoke OK");
if (fail) Deno.exit(1);
