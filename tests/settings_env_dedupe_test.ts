// Settings/env dedupe audit (Dec 15, 2026): one canonical name per
// setting. Legacy NOKEY_* env aliases and duplicate alias names
// (KONO_EMBED_URL/KONO_EMBED_ENDPOINT, KONO_TURSO_*, EMBED_API_KEY)
// were removed; required values live under the KONO_* names (Turso
// keeps its standard TURSO_* names, as wired in render.yaml).
// Duplicate settings controls (legacy Chat text size vs the
// chatFontSize preference, legacy editor theme choice) were removed.
function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (rel: string) => Deno.readTextFile(new URL(rel, import.meta.url));

Deno.test("env: .env.example has no duplicate or legacy names", async () => {
  const text = await read("../.env.example");
  const names = [...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
  assert(new Set(names).size === names.length, "duplicate env names in .env.example");
  for (const legacy of [
    "NOKEY_", "KONO_EMBED_URL", "KONO_EMBED_ENDPOINT",
    "KONO_TURSO_URL", "KONO_TURSO_TOKEN", "EMBED_API_KEY",
  ]) {
    assert(!names.some((n) => n === legacy || n.startsWith(legacy)), `legacy env name present: ${legacy}`);
  }
  for (const canonical of [
    "KONO_EMBED_SERVICE_URL", "KONO_EMBED_KEY", "KONO_EMBED_MODEL",
    "KONO_TOOLS", "KONO_TOOL_ROUNDS", "KONO_IDLE_MS", "KONO_STRICT_ERRORS",
    "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN",
  ]) {
    assert(names.includes(canonical), `canonical env name missing: ${canonical}`);
  }
});

Deno.test("env: code reads no NOKEY_* or duplicate alias names", async () => {
  for (const rel of [
    "../constants.ts", "../util.ts", "../state.ts", "../kv-store.ts",
    "../engine/runtime-settings.ts", "../engine/sampling.ts",
    "../engine/stall/turns.ts", "../routes/chat/idle.ts",
    "../toolbox/embed-client.ts", "../embed-service/main.ts",
  ]) {
    const text = await read(rel);
    assert(!/NOKEY_[A-Z]/.test(text), `${rel} still reads NOKEY_*`);
    for (const alias of ["KONO_EMBED_URL", "KONO_EMBED_ENDPOINT", "KONO_TURSO_", "EMBED_API_KEY"]) {
      assert(!text.includes(alias), `${rel} still reads duplicate alias ${alias}`);
    }
  }
});

Deno.test("settings: duplicate controls removed, canonical ones remain", async () => {
  const html = await read("../index.html");
  assert(!html.includes('id="ptext-size"'), "legacy Chat text size duplicates chatFontSize");
  assert(html.includes("Light / dark mode"), "theme chips relabeled, not a second color theme");
  const prefs = await read("../ui/preferences.js");
  assert(prefs.includes("chatFontSize"), "canonical chat font size preference remains");
  assert(!prefs.includes("Visual Studio Dark (legacy)"), "legacy duplicate editor theme removed");
  assert(prefs.includes('default: "vscodeDark"'), "editor theme default is the canonical choice");
});
