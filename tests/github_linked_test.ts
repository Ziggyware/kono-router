import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
// deno-lint-ignore no-explicit-any
type Any = any;
const ctx = vm.createContext({ console });
vm.runInContext(await readFile("ui/github-linked.js", "utf8"), ctx);
const core = (ctx as Any).githubLinkedCore as Any;

Deno.test("linked repo dir + file selection keeps source, skips binary/vendor/large", () => {
  assert(core.ghlRepoDir("Ziggyware/kono-router") === "github/Ziggyware-kono-router", "dir");
  const tree = [
    { type: "blob", path: "src/app.ts", size: 100 },
    { type: "blob", path: "README.md", size: 50 },
    { type: "blob", path: "Dockerfile", size: 50 },
    { type: "blob", path: "logo.png", size: 50 },
    { type: "blob", path: "node_modules/x/index.js", size: 50 },
    { type: "blob", path: "big.ts", size: 999999 },
    { type: "tree", path: "src" },
  ];
  const { files, skipped, total } = core.ghlSelectFiles(tree);
  assert(files.map((f: Any) => f.path).join(",") === "src/app.ts,README.md,Dockerfile", "picked");
  assert(skipped.binary === 1 && skipped.vendor === 1 && skipped.large === 1 && total === 6, "skips counted");
});

Deno.test("multiple repos link to one chat, dedupe + cap + sanitize", () => {
  let list: Any[] = [];
  list = core.ghlMergeLinked(list, { repo: "a/one", branch: "main", files: 3 });
  list = core.ghlMergeLinked(list, { repo: "b/two", branch: "dev", files: 5 });
  list = core.ghlMergeLinked(list, { repo: "a/one", branch: "v2", files: 4 });
  assert(list.length === 2 && list[1].repo === "a/one" && list[1].branch === "v2", "two repos, re-link replaces");
  for (let i = 0; i < 10; i++) list = core.ghlMergeLinked(list, { repo: `o/r${i}`, branch: "main", files: 1 });
  assert(list.length === 8, "cap 8");
  const clean = core.ghlSanitizeLinked([{ repo: "a/one" }, { repo: "bad" }, null, { repo: "b/two", branch: "x", files: "7" }]);
  assert(clean.length === 2 && clean[0].dir === "github/a-one" && clean[1].files === 7, "sanitize");
  assert(core.ghlHash("same") === core.ghlHash("same") && core.ghlHash("a") !== core.ghlHash("b"), "hash stable");
});

Deno.test("linked repos are wired per chat: state, persistence, chips, policy", async () => {
  const convs = await readFile("ui/chat-conversations.js", "utf8");
  assert(convs.includes("linkedRepos") && convs.includes("paintLinkedRepos"), "per-chat state + repaint on switch");
  const persist = await readFile("ui/chat-persistence.js", "utf8");
  assert(persist.includes("linkedRepos: Array.isArray(cs.linkedRepos)"), "persisted with open chats");
  const html = await readFile("index.html", "utf8");
  assert(html.includes("/ui/github-linked.js"), "script loaded");
  const policy = await readFile("engine/request-policy.ts", "utf8");
  assert(policy.includes("github/<owner>-<repo>/"), "agent told where linked source lives");
  const mod = await readFile("ui/github-linked.js", "utf8");
  assert(mod.includes("kept ${kept} locally modified") || mod.includes("locally modified"), "refresh keeps local edits");
  assert(mod.includes("gh-linked-bar") && mod.includes("Link repo to chat"), "chips + link button");
});

const solCtx = vm.createContext({ console });
vm.runInContext(await readFile("ui/solution-view.js", "utf8"), solCtx);
const sol = (solCtx as Any).solutionViewCore as Any;

Deno.test("solution view groups root, linked repos and marker folders as projects", () => {
  const files = [
    { path: "index.html" }, { path: "app.js" }, { path: "assets/logo.txt" },
    { path: "github/acme-widgets/src/widget.ts" }, { path: "github/acme-widgets/.kono-repo.json" },
    { path: "github/acme-gadgets/main.py" },
    { path: "tools/package.json" }, { path: "tools/src/index.ts" },
  ];
  const linked = [{ repo: "acme/widgets", branch: "main", dir: "github/acme-widgets", files: 2 }];
  const projects = sol.solProjects(files, linked);
  assert(projects[0].name === "Workspace (root)" && projects.length === 4, projects.map((p: Any) => p.name).join("|")); const byName = Object.fromEntries(projects.map((p: Any) => [p.name, p]));
  assert(projects[0].entry === "index.html" && projects[0].files === 3, "root entry + plain folder folded in");
  assert(byName["acme/widgets"].kind.includes("GitHub repo") && byName["acme/widgets"].entry === "github/acme-widgets/src/widget.ts", "linked repo project");
  assert(byName["tools"].entry === "tools/src/index.ts", "folder project entry");
});

Deno.test("solution view is wired: button, load-in-editor, per-chat selection", async () => {
  const html = await readFile("index.html", "utf8");
  assert(html.includes("/ui/solution-view.js"), "script loaded");
  const mod = await readFile("ui/solution-view.js", "utf8");
  assert(mod.includes("wsp-solution") && mod.includes("wspEdit(project.entry)"), "button + opens entry in editor");
  assert(mod.includes("solutionProject"), "selection stored per chat");
});

Deno.test("search scopes: project / solution / chat / all levels", () => {
  const linked = [{ repo: "acme/widgets", dir: "github/acme-widgets" }];
  assert(sol.solScopePrefixes("project", "tools", linked).join() === "tools", "project prefix");
  assert(sol.solScopePrefixes("chat", "tools", linked).join() === "github/acme-widgets", "chat = linked repos");
  assert(sol.solScopePrefixes("solution", "tools", linked).join() === "", "solution = whole workspace");
  assert(sol.solScopePrefixes("all", "tools", linked).join() === "", "all = whole workspace");
  const files = [{ path: "tools/widget.ts" }, { path: "github/acme-widgets/widget.ts" }, { path: "other.ts" }];
  assert(sol.solFileMatches(files, "widget", ["tools"]).length === 1, "project file search");
  assert(sol.solFileMatches(files, "widget", [""]).length === 2, "all file search");
  const msgs = sol.solMessageMatches([{ role: "user", content: "fix the Widget please" }, { role: "assistant", content: "done" }], "widget");
  assert(msgs.length === 1 && msgs[0].role === "user", "chat message search");
});

Deno.test("search_contents tool exists with levels", async () => {
  const tools = await readFile("toolbox/files/tools.ts", "utf8");
  assert(tools.includes('name: "search_contents"'), "tool registered");
  assert(tools.includes('"project", "solution", "chat", "all"'), "levels");
  const mod = await readFile("ui/solution-view.js", "utf8");
  assert(mod.includes("sol-scope") && mod.includes('"search_contents"'), "UI scope + content tool");
});

Deno.test("gitignore semantics: negation, dir-only, anchored, **, nested", async () => {
  const { parseGitignore, isGitignored, gitignoreRulesFrom } = await import("../toolbox/gitignore.ts");
  const rules = parseGitignore("*.log\n!important.log\nbuild/\n/root.txt\ndocs/*.tmp\n**/generated/**\nnode_modules\n");
  assert(isGitignored("a/b.log", rules), "*.log anywhere");
  assert(!isGitignored("important.log", rules), "negation wins");
  assert(isGitignored("build/out.js", rules), "dir-only covers contents");
  assert(!isGitignored("build", rules), "dir-only does not match a file named build");
  assert(isGitignored("build", rules, true), "dir-only matches the directory");
  assert(isGitignored("root.txt", rules) && !isGitignored("sub/root.txt", rules), "anchored");
  assert(isGitignored("docs/x.tmp", rules) && !isGitignored("docs/deep/x.tmp", rules), "embedded slash anchored, * one level");
  assert(isGitignored("src/generated/a/b.ts", rules), "** crosses directories");
  assert(isGitignored("node_modules/pkg/index.js", rules), "basename dir at any depth");
  assert(!isGitignored("src/app.ts", rules), "source not ignored");
  const nested = gitignoreRulesFrom([
    { path: ".gitignore", text: "*.log\n" },
    { path: "sub/.gitignore", text: "!keep.log\nlocal.txt\n" },
  ]);
  assert(isGitignored("sub/a.log", nested), "root rule applies in subdir");
  assert(!isGitignored("sub/keep.log", nested), "nested negation wins");
  assert(isGitignored("sub/local.txt", nested) && !isGitignored("local.txt", nested), "nested scoped");
  // JS mirror agrees
  const jsRules = core.ghlRulesFrom([{ path: ".gitignore", text: "*.log\n!important.log\nbuild/\n" }]);
  assert(core.ghlIsIgnored("x.log", jsRules) && !core.ghlIsIgnored("important.log", jsRules) && core.ghlIsIgnored("build/a.js", jsRules), "JS matcher");
});

Deno.test("search/indexing/link respect gitignore; github content search wired", async () => {
  const tools = await readFile("toolbox/files/tools.ts", "utf8");
  assert(tools.includes("respect_gitignore") && tools.includes("loadGitignoreRules"), "search tools respect gitignore");
  const rag = await readFile("toolbox/rag-live.ts", "utf8");
  assert(rag.includes("isGitignored") && rag.includes("removeFileChunks"), "indexing skips + purges ignored");
  const linked = await readFile("ui/github-linked.js", "utf8");
  assert(linked.includes("searchGithubContents") && linked.includes("/search/code"), "github content search");
  assert(linked.includes("gh-search-all") && linked.includes("gh-search-repo"), "specific + all repos UI");
  assert(linked.includes("skipped.gitignored"), "link respects repo gitignore");
});
