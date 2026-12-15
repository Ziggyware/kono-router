// deno-lint-ignore-file no-explicit-any
/**
 * Project-type build/run tests: build several kinds of projects through the
 * workspace tools (fs_write/fs_patch/fs_read/fs_list, the same path the agent
 * and the template buttons use), statically check them the way the preview
 * loads them (ws_check), then actually run them and verify output:
 *
 *   - every FILE_TEMPLATES starter (html/js/ts/css/json/md/test) from
 *     ui/workspace-kit-status.js, written + checked + run/parsed
 *   - a multi-file HTML app (index.html + style.css + app.js + data.json)
 *   - a multi-file TypeScript program (deno check + deno run, stdout)
 *   - a JSON data project consumed by a JS module
 *   - a Markdown docs project with a cross-file link
 *   - sequential edits: patch one file, re-run, other files untouched
 *   - a broken project: ws_check must report the errors
 *
 * No network. Run: deno test --unstable-kv -A tests/project_types_build_run_test.ts
 */
import { executeTool, type ToolExecutionOk } from "../tools.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const eq = (a: unknown, b: unknown, msg: string) => {
  if (a !== b) {
    throw new Error(
      `${msg}\n  actual: ${JSON.stringify(a)}\n  expect: ${JSON.stringify(b)}`,
    );
  }
};

async function run(
  name: string,
  args: unknown,
  namespace: string,
): Promise<any> {
  const exec = await executeTool(name, args, { caps: { namespace } });
  if (!exec.ok) {
    throw new Error(
      `${name} failed: ${exec.code} ${exec.error} ${
        JSON.stringify(exec.issues ?? []).slice(0, 300)
      }`,
    );
  }
  return (exec as ToolExecutionOk).result;
}

const ns = (kind: string) => `proj-${kind}-${crypto.randomUUID()}`;

async function build(
  namespace: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const r = await run("fs_write", { path, content }, namespace);
    assert(
      r.created === true,
      `fs_write ${path} should create: ${JSON.stringify(r)}`,
    );
    const read = await run("fs_read", { path }, namespace);
    eq(read.content, content, `fs_read ${path} round-trips what was written`);
  }
  const list = await run("fs_list", {}, namespace);
  eq(
    list.count,
    Object.keys(files).length,
    "fs_list count matches built files",
  );
}

async function checkClean(namespace: string, entry?: string): Promise<any> {
  const res = await run("ws_check", entry ? { entry } : {}, namespace);
  assert(
    res.errors === 0 && res.ok === true,
    `ws_check should be clean, got ${
      JSON.stringify(res.diagnostics).slice(0, 600)
    }`,
  );
  return res;
}

// ---- minimal DOM stub for running browser code headlessly -------------------

class El {
  textContent = "";
  children: El[] = [];
  listeners = new Map<string, (() => void)[]>();
  constructor(public tag = "div") {}
  appendChild(child: El): El {
    this.children.push(child);
    return child;
  }
  addEventListener(type: string, fn: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  click(): void {
    for (const fn of this.listeners.get("click") ?? []) fn();
  }
}

function fakeDocument(selectors: Record<string, El> = {}) {
  return {
    body: new El("body"),
    createElement: (tag: string) => new El(tag),
    querySelector: (sel: string) => selectors[sel] ?? null,
  };
}

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    map,
  };
}

async function importSource(source: string): Promise<any> {
  return await import(
    `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`
  );
}

/** Write workspace files to a temp dir and run them with Deno for real. */
async function denoRun(
  namespace: string,
  paths: string[],
  entry: string,
): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "kono-proj-" });
  try {
    for (const path of paths) {
      const { content } = await run("fs_read", { path }, namespace);
      const dest = `${dir}/${path}`;
      await Deno.mkdir(dest.slice(0, dest.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.writeTextFile(dest, content);
    }
    const check = await new Deno.Command(Deno.execPath(), {
      args: ["check", "--quiet", entry],
      cwd: dir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(
      check.success,
      `deno check ${entry}: ${new TextDecoder().decode(check.stderr)}`,
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", entry],
      cwd: dir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(
      out.success,
      `deno run ${entry}: ${new TextDecoder().decode(out.stderr)}`,
    );
    return new TextDecoder().decode(out.stdout);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

// ---- the actual starter templates shipped in the UI --------------------------

async function loadTemplates(): Promise<
  Record<string, { path: string; content: string }>
> {
  const src = await Deno.readTextFile(
    new URL("../ui/workspace-kit-status.js", import.meta.url),
  );
  const a = src.indexOf("const STARTER_HTML");
  const b = src.indexOf("function uniqueWsPath", a);
  assert(
    a >= 0 && b > a,
    "template block markers present in workspace-kit-status.js",
  );
  return new Function(`${src.slice(a, b)}; return FILE_TEMPLATES;`)();
}

Deno.test("templates: every starter builds, checks clean, and runs", async () => {
  const templates = await loadTemplates();
  eq(
    Object.keys(templates).sort().join(","),
    "css,game,html,js,json,md,react,svg,test,ts,vue",
    "template set is the shipped eleven",
  );

  for (const [kind, tpl] of Object.entries(templates)) {
    const namespace = ns(`tpl-${kind}`);
    // Source-before-tests policy: the UI-test starter builds after a
    // source file exists, like every real workspace.
    if (kind === "test") {
      await build(namespace, { "index.html": templates.html.content, [tpl.path]: tpl.content });
    } else {
      await build(namespace, { [tpl.path]: tpl.content });
    }
    await checkClean(namespace);
  }

  // HTML starter: run its inline module, click the button, count increments
  // and persists to localStorage.
  {
    const html = templates.html.content;
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)
      ?.[1];
    assert(script, "html template has an inline module script");
    const count = new El("span");
    const tap = new El("button");
    const storage = fakeStorage();
    new Function("document", "localStorage", script)(
      fakeDocument({ "#count": count, "#tap": tap }),
      storage,
    );
    eq(String(count.textContent), "0", "html starter initial count");
    tap.click();
    tap.click();
    eq(String(count.textContent), "2", "html starter count after two taps");
    eq(storage.map.get("taps"), "2", "html starter persists taps");
  }

  // JS starter: importing it auto-runs init() against document.body.
  {
    const doc = fakeDocument();
    const prev = (globalThis as any).document;
    (globalThis as any).document = doc;
    try {
      const mod = await importSource(templates.js.content);
      eq(typeof mod.init, "function", "js template exports init");
    } finally {
      (globalThis as any).document = prev;
    }
    eq(doc.body.children.length, 1, "js template appended one element");
    eq(
      doc.body.children[0].textContent,
      "Hello from app.js",
      "js template output",
    );
  }

  // TS starter: typechecks and prints its greeting under Deno.
  {
    const namespace = ns("tpl-ts-run");
    await build(namespace, { [templates.ts.path]: templates.ts.content });
    const stdout = await denoRun(
      namespace,
      [templates.ts.path],
      templates.ts.path,
    );
    eq(stdout.trim(), "Hello, world!", "ts template stdout");
  }

  // CSS / JSON / MD / test starters: parse and verify their payloads.
  assert(
    /--acc:\s*#c9ff4a/.test(templates.css.content) &&
      /box-sizing:\s*border-box/.test(templates.css.content),
    "css template carries theme tokens + box-sizing",
  );
  eq(
    JSON.parse(templates.json.content).name,
    "workspace",
    "json template parses with expected name",
  );
  assert(
    /^# Project/m.test(templates.md.content) &&
      templates.md.content.includes("index.html"),
    "md template has heading + structure",
  );
  const cases = JSON.parse(templates.test.content);
  assert(
    Array.isArray(cases) &&
      cases[0].steps.some((s: any) => s.expect === "body"),
    "test template is a runnable app_test case list",
  );
});

// ---- multi-file project types ------------------------------------------------

Deno.test("html app project: index + css + js module + data builds and runs", async () => {
  const namespace = ns("html-app");
  await build(namespace, {
    "index.html": [
      "<!DOCTYPE html>",
      '<html><head><meta charset="utf-8"><title>Counter</title>',
      '<link rel="stylesheet" href="style.css"></head>',
      '<body><main id="app"></main>',
      '<script type="module">import { mount } from "./app.js"; mount(document.querySelector("#app"));</script>',
      "</body></html>",
      "",
    ].join("\n"),
    "style.css":
      ":root { --acc: #7ee787; }\nbody { margin: 0; color: var(--acc); }\n",
    "app.js": [
      "export function mount(root) {",
      '  const label = document.createElement("p");',
      '  label.textContent = "count: 0";',
      '  const btn = document.createElement("button");',
      '  btn.textContent = "increment";',
      "  let n = 0;",
      '  btn.addEventListener("click", () => { label.textContent = "count: " + ++n; });',
      "  root.appendChild(label);",
      "  root.appendChild(btn);",
      "  return { label, btn };",
      "}",
      "",
    ].join("\n"),
    "data.json": '{ "title": "Counter", "start": 0 }\n',
  });
  const checked = await checkClean(namespace, "index.html");
  eq(checked.entry, "index.html", "preview entry detected as index.html");

  const appSrc = (await run("fs_read", { path: "app.js" }, namespace)).content;
  const doc = fakeDocument();
  const prev = (globalThis as any).document;
  (globalThis as any).document = doc;
  try {
    const { mount } = await importSource(appSrc);
    const root = new El("main");
    const { label, btn } = mount(root);
    eq(label.textContent, "count: 0", "app initial render");
    btn.click();
    btn.click();
    btn.click();
    eq(label.textContent, "count: 3", "app output after three clicks");
  } finally {
    (globalThis as any).document = prev;
  }
});

Deno.test("typescript project: multi-file program typechecks and prints", async () => {
  const namespace = ns("ts-app");
  await build(namespace, {
    "src/lib.ts": [
      "export interface Item { name: string; qty: number; price: number }",
      "export function total(items: Item[]): number {",
      "  return items.reduce((sum, i) => sum + i.qty * i.price, 0);",
      "}",
      "",
    ].join("\n"),
    "src/main.ts": [
      'import { total, type Item } from "./lib.ts";',
      "const cart: Item[] = [",
      '  { name: "bolts", qty: 4, price: 0.5 },',
      '  { name: "panel", qty: 2, price: 10 },',
      "];",
      'console.log("total=" + total(cart).toFixed(2));',
      "",
    ].join("\n"),
  });
  await checkClean(namespace);
  const stdout = await denoRun(
    namespace,
    ["src/lib.ts", "src/main.ts"],
    "src/main.ts",
  );
  eq(stdout.trim(), "total=22.00", "ts program stdout");
});

Deno.test("json data project: module consumes workspace data correctly", async () => {
  const namespace = ns("json-app");
  await build(namespace, {
    "data.json": JSON.stringify(
      {
        items: [
          { name: "a", qty: 2 },
          { name: "b", qty: 5 },
          { name: "c", qty: 3 },
        ],
      },
      null,
      2,
    ) + "\n",
    "summarize.js": [
      "export function summarize(data) {",
      "  const qty = data.items.reduce((s, i) => s + i.qty, 0);",
      "  const top = [...data.items].sort((x, y) => y.qty - x.qty)[0];",
      '  return data.items.length + " items, " + qty + " units, top=" + top.name;',
      "}",
      "",
    ].join("\n"),
  });
  await checkClean(namespace);
  const data = JSON.parse(
    (await run("fs_read", { path: "data.json" }, namespace)).content,
  );
  const { summarize } = await importSource(
    (await run("fs_read", { path: "summarize.js" }, namespace)).content,
  );
  eq(summarize(data), "3 items, 10 units, top=b", "json project output");
});

Deno.test("markdown docs project: headings and cross-file link resolve", async () => {
  const namespace = ns("md-docs");
  await build(namespace, {
    "README.md":
      "# Guide\n\nStart with [setup](docs/setup.md), then read on.\n",
    "docs/setup.md":
      "# Setup\n\n## Install\n\nRun it.\n\n## Verify\n\nCheck output.\n",
  });
  await checkClean(namespace);
  const readme =
    (await run("fs_read", { path: "README.md" }, namespace)).content;
  const link = readme.match(/\]\(([^)]+)\)/)?.[1];
  eq(link, "docs/setup.md", "readme link target");
  const list = await run("fs_list", { glob: "**/*.md" }, namespace);
  eq(list.count, 2, "both docs listed");
  const setup = (await run("fs_read", { path: link }, namespace)).content;
  assert(
    /^# Setup/m.test(setup) && /^## Verify/m.test(setup),
    "linked doc has expected headings",
  );
});

// ---- sequential requests update the right files ------------------------------

Deno.test("sequential edits: patch one file, re-run, others untouched", async () => {
  const namespace = ns("seq");
  await build(namespace, {
    "index.html":
      '<!DOCTYPE html><html><head><title>v1</title></head><body><script type="module" src="./app.js"></script></body></html>\n',
    "app.js": 'export const greeting = () => "hello v1";\n',
    "style.css": "body { color: #fff; }\n",
  });
  const cssBefore =
    (await run("fs_read", { path: "style.css" }, namespace)).content;

  const runGreeting = async () =>
    (await importSource(
      (await run("fs_read", { path: "app.js" }, namespace)).content,
    )).greeting();
  eq(await runGreeting(), "hello v1", "initial run output");

  // Request 2: change only the greeting.
  const patched = await run("fs_patch", {
    path: "app.js",
    edits: [{ old: "hello v1", new: "hello v2" }],
  }, namespace);
  assert(patched.changed === true, "app.js patch applied");
  eq(await runGreeting(), "hello v2", "output after patch + re-run");
  eq(
    (await run("fs_read", { path: "style.css" }, namespace)).content,
    cssBefore,
    "style.css untouched by app.js patch",
  );
  assert(
    (await run("fs_read", { path: "index.html" }, namespace)).content.includes(
      "<title>v1</title>",
    ),
    "index.html untouched by app.js patch",
  );

  // Request 3: change only the title; greeting stays v2; project still clean.
  await run("fs_patch", {
    path: "index.html",
    edits: [{ old: "<title>v1</title>", new: "<title>v2</title>" }],
  }, namespace);
  assert(
    (await run("fs_read", { path: "index.html" }, namespace)).content.includes(
      "<title>v2</title>",
    ),
    "title updated",
  );
  eq(await runGreeting(), "hello v2", "greeting still v2 after title patch");
  await checkClean(namespace, "index.html");
});

// ---- broken projects are caught ----------------------------------------------

Deno.test("broken project: ws_check reports syntax and import errors", async () => {
  const namespace = ns("broken");
  await build(namespace, {
    "index.html":
      '<!DOCTYPE html><html><body><script type="module" src="./app.js"></script></body></html>\n',
    "app.js":
      'import { missing } from "./nope.js";\nconst x = ;\nconsole.log(missing);\n',
  });
  const res = await run("ws_check", { entry: "index.html" }, namespace);
  assert(
    res.ok === false && res.errors >= 1,
    `broken project must fail check: ${JSON.stringify(res).slice(0, 400)}`,
  );
  const messages = res.diagnostics.map((d: any) => d.message).join(" | ");
  assert(
    /nope\.js|resolve/.test(messages),
    `diagnostics name the missing import: ${messages}`,
  );
});
