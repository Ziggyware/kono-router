/** Embedding health display: header/infobar/HUD line from lite health. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("embedHealthText names kono-router-embedding in every mode", async () => {
  const src = await read("ui/health-client.js");
  const g: any = {};
  new Function("globalThis", src)(g);
  const fmt = g.embedHealthText;
  assert(typeof fmt === "function", "formatter exported");
  const up = fmt({ embeddings: { mode: "remote", endpoint: "https://kono-router-dev.onrender.com", root_url: "https://kono-router-embedding.onrender.com", health_url: "https://kono-router-embedding.onrender.com/health", source: "sibling", model: "all-MiniLM-L6-v2", dims: 384, last_ok_at: "2026-12-15T08:00:00Z" } });
  assert(up.ok === true && up.text.includes("kono-router-embedding") && up.text.includes("✓") && up.text.includes("384d"), `up: ${up.text}`);
  const down = fmt({ embeddings: { mode: "remote-unreachable", endpoint: null, candidates: ["https://kono-router-dev.onrender.com"], last_error: "404", next_discovery_at: "2026-12-15T08:05:00Z" } });
  assert(down.ok === false && down.text.includes("kono-router-embedding") && down.text.includes("unreachable"), `down: ${down.text}`);
  assert(down.title.includes("404"), "error in title");
  assert(up.text.includes("available") && up.href.endsWith("/health"), `up link: ${up.href}`);
  assert(up.href === "https://kono-router-dev.onrender.com/health" && up.rootHref === "https://kono-router-dev.onrender.com", `up links use discovered URL: ${up.href}`);
  assert(down.href === "https://kono-router-dev.onrender.com/health", `down link: ${down.href}`);
  const local = fmt({ embeddings: { mode: "local", candidates: [] } });
  assert(local.text === "embed local ✓ available" && local.ok === true, "local mode");
  assert(fmt(null).ok === null, "unknown mode");
});

Deno.test("header, infobar and HUD all display embedding health", async () => {
  const shell = await read("ui/core-shell.js");
  const info = await read("ui/cli-infobar.js");
  const hud = await read("ui/cli-hud.js");
  assert(shell.includes("embedHealthText(health)"), "header conn label");
  assert(info.includes('cell("EMBED"'), "infobar cell");
  assert(hud.includes('["EMBED"'), "HUD panel");
});
