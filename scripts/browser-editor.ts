/** Browser editor checks: boots the server on a scratch port, runs
 * tests/editor_browser.mjs (which includes editor_visual_checks.mjs)
 * headlessly via Playwright Core, then shuts the server down.
 * Chromium resolution: $CHROMIUM_PATH, else a system Chrome/Edge,
 * else Playwright's bundled Chromium. Port: $BROWSER_TEST_PORT (8317).
 * If a server is already running at KONO_UI_URL, set
 * BROWSER_EDITOR_EXTERNAL=1 to reuse it instead of spawning one. */
import { existsSync } from "node:fs";

const port = Number(Deno.env.get("BROWSER_TEST_PORT") ?? 8317);
const origin = Deno.env.get("KONO_UI_URL") ?? `http://127.0.0.1:${port}`;
const external = Deno.env.get("BROWSER_EDITOR_EXTERNAL") === "1";

function findChromium(): string | undefined {
  const fromEnv = Deno.env.get("CHROMIUM_PATH");
  if (fromEnv) return fromEnv;
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => existsSync(p));
}

async function waitForServer(url: string, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      await r.body?.cancel();
      if (r.status < 500) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

let server: Deno.ChildProcess | undefined;
try {
  if (!external) {
    server = new Deno.Command(Deno.execPath(), {
      args: ["run", "--unstable-kv", "--unstable-cron", "-A", "main.ts"],
      env: { PORT: String(port) },
      stdout: "inherit",
      stderr: "inherit",
    }).spawn();
  }
  if (!(await waitForServer(`${origin}/`))) {
    console.error(`editor browser checks: server did not come up at ${origin}`);
    Deno.exit(2);
  }
  const env: Record<string, string> = { KONO_UI_URL: origin };
  const chromium = findChromium();
  if (chromium) env.CHROMIUM_PATH = chromium;
  // playwright-core is an isolated tools/browser package (the repo
  // node_modules tree is Deno-managed and npm cannot install into it).
  if (!existsSync("tools/browser/node_modules/playwright-core/index.mjs")) {
    console.log("browser-editor: installing playwright-core into tools/browser …");
    const install = new Deno.Command("npm", {
      args: ["install", "--prefix", "tools/browser", "--ignore-scripts"],
      stdout: "inherit",
      stderr: "inherit",
    }).spawn();
    const st = await install.status;
    if (!st.success) { console.error("browser-editor: playwright-core install failed"); Deno.exit(2); }
  }
  const run = new Deno.Command("node", {
    args: ["tests/editor_browser.mjs"],
    env,
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  const status = await run.status;
  Deno.exit(status.code);
} finally {
  try { server?.kill("SIGKILL"); } catch { /* already gone */ }
  try { await server?.status; } catch { /* already gone */ }
}
