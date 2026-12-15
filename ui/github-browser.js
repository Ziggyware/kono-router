// GitHub integration: browse repositories, browse a repo's code
// files and classes, pull a class into the workspace, and auto-hook
// it into the current editor file with an import. When the pulled
// class name conflicts with a name already in the current file, the
// user chooses precedence (pulled / existing) or both namespaces.
// Token (if saved in the GitHub sync panel) stays in this browser
// and is only sent to api.github.com.
function ghbStrip(line) {
  return line.replace(/\/\*.*?\*\//g, "").replace(/\/\/.*$/, "")
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
}
// Stateful strip: multi-line block comments and template literals must
// not leak braces into class-depth counting (a `}` in a template or a
// commented-out class otherwise truncates/extends the extraction).
function ghbStripLines(text) {
  const out = [];
  let state = ""; // "", "block", "template", quote char
  for (const line of String(text).split("\n")) {
    let res = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i], n = line[i + 1] || "";
      if (state === "block") { if (c === "*" && n === "/") { state = ""; i++; } continue; }
      if (state === "template") {
        if (c === "\\") { i++; continue; }
        if (c === "`") state = "";
        continue;
      }
      if (state) { if (c === "\\") i++; else if (c === state) state = ""; continue; }
      if (c === "/" && n === "*") { state = "block"; i++; continue; }
      if (c === "/" && n === "/") break;
      if (c === "`") { state = "template"; res += '""'; continue; }
      if (c === '"' || c === "'") { state = c; res += '""'; continue; }
      res += c;
    }
    if (state === '"' || state === "'") state = ""; // unterminated string ends at EOL
    out.push(res);
  }
  return out;
}
function ghbValidRepo(repo) {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)$/.exec(String(repo || ""));
  return Boolean(m) && !/^\.{1,2}$/.test(m[2]) && !m[2].endsWith(".git");
}
// Rename a local binding's occurrences without touching strings,
// comments, property accesses (obj.Name) or object keys ({Name: 1}).
function ghbRenameLocal(text, name, renamed) {
  const stripped = ghbStripLines(text);
  return String(text).split("\n").map((line, i) => {
    const code = stripped[i];
    let out = "", last = 0;
    for (const m of code.matchAll(new RegExp(`\\b${name}\\b`, "g"))) {
      const at = m.index;
      if (/\.\s*$/.test(code.slice(0, at))) continue; // property access, not the binding
      if (/^\s*:/.test(code.slice(at + name.length)) && /[{,]\s*$/.test(code.slice(0, at))) continue;
      out += line.slice(last, at) + renamed;
      last = at + name.length;
    }
    return out + line.slice(last);
  }).join("\n");
}
function ghbPullDecision(existing, incoming) {
  if (existing == null) return "write";
  return existing === incoming ? "same" : "confirm";
}
const GHB_CLASS = /^(\s*)(export\s+)?(default\s+)?(abstract\s+)?class\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+([A-Za-z_$][\w$.]*))?(?:\s+implements\s+([^{]+))?/;

function ghbParseClasses(text) {
  const lines = String(text).split("\n");
  const stripped = ghbStripLines(text);
  const out = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const code = stripped[i];
    if (depth === 0) {
      const m = GHB_CLASS.exec(code);
      if (m) out.push({
        name: m[5], line: i, exported: !!m[2], isDefault: !!m[3],
        extends: m[6] || "", implements: (m[7] || "").trim(),
        sig: lines[i].trim().replace(/\s*\{\s*$/, ""),
      });
    }
    for (const ch of code) { if (ch === "{") depth++; else if (ch === "}") depth--; }
  }
  return out;
}

function ghbExtractClass(text, name) {
  const lines = String(text).split("\n");
  const cls = ghbParseClasses(text).find((c) => c.name === name);
  if (!cls) return null;
  let start = cls.line;
  // Include decorators / JSDoc directly above.
  while (start > 0 && (/^\s*@/.test(lines[start - 1]) || /^\s*(\/\*\*|\*|\*\/)/.test(lines[start - 1]))) start--;
  const stripped = ghbStripLines(text);
  let depth = 0, started = false, end = cls.line;
  for (let i = cls.line; i < lines.length; i++) {
    const code = stripped[i];
    for (const ch of code) { if (ch === "{") { depth++; started = true; } else if (ch === "}") depth--; }
    end = i;
    if (started && depth <= 0) break;
  }
  let body = lines.slice(start, end + 1).join("\n");
  if (!cls.exported) body = body.replace(/^(\s*)(abstract\s+)?class\s+/m, "$1export $2class ");
  const imports = lines.filter((l) => /^\s*import\s/.test(l)).map((l) => l.trim());
  return { ...cls, text: body, imports };
}

function ghbConflict(text, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b(?:class|interface|function|const|let|var|type|enum)\\s+${esc}\\b`).test(text)) return "declaration";
  if (new RegExp(`import\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}`).test(text)) return "import";
  if (new RegExp(`import\\s+${esc}\\b`).test(text)) return "import";
  return "";
}

function ghbRelativeImport(fromPath, toPath) {
  const from = String(fromPath).split("/").slice(0, -1);
  const to = String(toPath).split("/");
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  const rel = [...Array(from.length - i).fill(".."), ...to.slice(i)].join("/")
    .replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, "");
  return rel.startsWith(".") ? rel : "./" + rel;
}

function ghbInsertImport(text, line) {
  const lines = String(text).split("\n");
  let at = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*import\s/.test(lines[i])) at = i + 1;
    else if (lines[i].trim() && at > 0) break;
    else if (lines[i].trim() && at === 0 && !/^\s*(\/\/|\/\*|\*)/.test(lines[i])) break;
  }
  lines.splice(at, 0, line);
  return lines.join("\n");
}

// mode: "plain" (no conflict) | "pulled" (pulled name wins, existing
// renamed Local<Name>) | "existing" (existing wins, pulled aliased
// <Repo><Name>) | "namespaces" (both: local name stays, pulled is
// reached as gh<Repo>.<Name>).
function ghbHook(text, { name, repo, importPath, mode }) {
  const repoTag = String(repo).split("/").pop().replace(/[^A-Za-z0-9]+(.)/g, (_, c) => c.toUpperCase())
    .replace(/^./, (c) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, "");
  if (mode === "namespaces") {
    const ns = "gh" + repoTag;
    return { text: ghbInsertImport(text, `import * as ${ns} from "${importPath}";`), usage: `${ns}.${name}` };
  }
  if (mode === "existing") {
    const alias = repoTag + name;
    return { text: ghbInsertImport(text, `import { ${name} as ${alias} } from "${importPath}";`), usage: alias };
  }
  let out = text;
  if (mode === "pulled" && ghbConflict(text, name) === "declaration") {
    out = ghbRenameLocal(out, name, "Local" + name);
  } else if (mode === "pulled" && ghbConflict(text, name) === "import") {
    // Rename the existing import binding (not the exported name) and
    // its usages; leaving it would duplicate the binding = SyntaxError.
    out = out
      .replace(new RegExp(`(import\\s*\\{[^}]*\\b)${name}(\\s*[,}])`), `$1${name} as Local${name}$2`)
      .replace(new RegExp(`import\\s+${name}(\\s+from\\s+)`), `import Local${name}$1`)
      .replace(new RegExp(`import\\s+\\*\\s+as\\s+${name}(\\s+from\\s+)`), `import * as Local${name}$1`);
    out = out.split("\n").map((l) => /^\s*import\s/.test(l) ? l : ghbRenameLocal(l, name, "Local" + name)).join("\n");
  }
  return { text: ghbInsertImport(out, `import { ${name} } from "${importPath}";`), usage: name };
}

globalThis.githubBrowserCore = { ghbParseClasses, ghbExtractClass, ghbConflict, ghbRelativeImport, ghbInsertImport, ghbHook, ghbValidRepo, ghbRenameLocal, ghbPullDecision, ghbStripLines };

// ---- panel UI (browser only) ----
if (typeof document !== "undefined") {
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  let panel = null, state = { repo: "", branch: "main", files: [], file: "", classes: [], picked: null };
  const token = () => { try { return store.get("gh", {}).token || ""; } catch { return ""; } };
  async function api(path) {
    const t = token();
    const res = await fetch("https://api.github.com" + path, {
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(t ? { Authorization: "Bearer " + t } : {}) },
    });
    if (!res.ok) {
      const reset = res.headers.get("x-ratelimit-reset");
      const hint = (res.status === 403 || res.status === 429) && reset
        ? ` (rate limit; resets ${new Date(Number(reset) * 1000).toLocaleTimeString()})` : "";
      throw new Error(`GitHub ${res.status}${hint}: ${(await res.text()).slice(0, 160)}`);
    }
    return res.json();
  }
  const b64 = (b) => new TextDecoder().decode(Uint8Array.from(atob(String(b).replace(/\s/g, "")), (c) => c.charCodeAt(0)));

  globalThis.openGithubBrowser = async () => {
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "stdlib-panel ghb-panel";
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-label", "GitHub repository and class browser");
      panel.innerHTML = `
        <div class="stdlib-head"><strong>GitHub</strong><span class="stdlib-count ghb-stat"></span>
          <button type="button" class="stdlib-close" aria-label="Close GitHub browser">×</button></div>
        <div class="stdlib-controls">
          <input class="stdlib-q ghb-q" type="search" placeholder="Search repositories, or owner/repo…" aria-label="Search GitHub repositories" autocomplete="off" spellcheck="false">
          <button type="button" class="ghb-search">Search</button>
          <button type="button" class="ghb-mine">My repos</button>
        </div>
        <div class="stdlib-list ghb-list" role="listbox" aria-label="GitHub results"></div>
        <div class="stdlib-detail ghb-detail" hidden></div>`;
      document.body.appendChild(panel);
      panel.querySelector(".stdlib-close").onclick = () => { panel.hidden = true; };
      panel.addEventListener("keydown", (e) => { if (e.key === "Escape") panel.hidden = true; });
      panel.querySelector(".ghb-search").onclick = () => searchRepos();
      panel.querySelector(".ghb-q").addEventListener("keydown", (e) => { if (e.key === "Enter") searchRepos(); });
      panel.querySelector(".ghb-mine").onclick = () => myRepos();
    }
    panel.hidden = false;
    panel.querySelector(".ghb-q").focus();
    if (!state.repo) stat(token() ? "Search, or list your repos." : "Search public repos (add a token in GitHub sync for private / your repos).");
  };
  const stat = (t) => { panel.querySelector(".ghb-stat").textContent = t; };
  const listEl = () => panel.querySelector(".ghb-list");
  const detailEl = () => panel.querySelector(".ghb-detail");
  function note(t) { listEl().innerHTML = `<div class="stdlib-note">${esc(t)}</div>`; }

  async function searchRepos() {
    const q = panel.querySelector(".ghb-q").value.trim();
    if (!q) return;
    detailEl().hidden = true;
    if (ghbValidRepo(q)) return openRepo(q);
    stat("searching…");
    try {
      const data = await api(`/search/repositories?q=${encodeURIComponent(q)}&per_page=30`);
      showRepos(data.items || []);
    } catch (e) { stat(""); note(e.message); }
  }
  async function myRepos() {
    detailEl().hidden = true;
    if (!token()) { note("No token saved — add one in the GitHub sync panel first."); return; }
    stat("loading your repos…");
    try { showRepos(await api("/user/repos?per_page=50&sort=updated")); }
    catch (e) { stat(""); note(e.message); }
  }
  function showRepos(repos) {
    stat(`${repos.length} repositories`);
    listEl().innerHTML = repos.length ? repos.map((r, i) =>
      `<button type="button" class="stdlib-item" data-i="${i}" role="option">
         <span class="stdlib-name">${esc(r.full_name)}</span>
         <span class="stdlib-kind-tag">${r.private ? "private" : esc(r.language || "repo")}</span>
         <span class="stdlib-sig">${esc(r.description || "")}</span></button>`).join("")
      : `<div class="stdlib-note">No repositories found.</div>`;
    listEl().querySelectorAll(".stdlib-item").forEach((b) =>
      b.onclick = () => openRepo(repos[Number(b.dataset.i)].full_name, repos[Number(b.dataset.i)].default_branch));
  }
  async function openRepo(repo, branch) {
    if (!ghbValidRepo(repo)) { note(`Not a valid owner/repo: ${repo}`); return; }
    state = { repo, branch: branch || "main", files: [], file: "", classes: [], picked: null };
    detailEl().hidden = true;
    stat(`loading ${repo}…`);
    try {
      if (!branch) branch = state.branch = (await api(`/repos/${repo}`)).default_branch || "main";
      const tree = await api(`/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      state.files = (tree.tree || []).filter((n) => n.type === "blob" &&
        /\.(?:[cm]?[jt]s|[jt]sx|cs|py|java|go|rs|cpp|cxx|hpp)$/i.test(n.path) && (n.size ?? 0) <= 512000);
      stat(`${repo}@${branch} · ${state.files.length} code files${tree.truncated ? " (tree truncated)" : ""}`);
      showFiles("");
    } catch (e) { stat(""); note(e.message); }
  }
  function showFiles(filter) {
    const files = state.files.filter((f) => !filter || f.path.toLowerCase().includes(filter)).slice(0, 200);
    listEl().innerHTML = `<div class="stdlib-controls"><input class="stdlib-q ghb-filter" type="search"
        placeholder="Filter files…" aria-label="Filter repository files" value="${esc(filter)}"></div>` +
      (files.length ? files.map((f, i) =>
        `<button type="button" class="stdlib-item" data-i="${i}" role="option">
           <span class="stdlib-name">${esc(f.path)}</span><span class="stdlib-kind-tag">${Math.max(1, Math.round((f.size || 0) / 1024))}k</span></button>`).join("")
        : `<div class="stdlib-note">No code files match.</div>`);
    const input = listEl().querySelector(".ghb-filter");
    input.oninput = () => { const v = input.value; showFiles(v.toLowerCase()); const n = listEl().querySelector(".ghb-filter"); n.focus(); n.setSelectionRange(v.length, v.length); };
    listEl().querySelectorAll(".stdlib-item").forEach((b) => b.onclick = () => openFile(files[Number(b.dataset.i)].path));
  }
  async function openFile(path) {
    state.file = path;
    stat(`loading ${path}…`);
    try {
      const file = await api(`/repos/${state.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(state.branch)}`);
      const text = b64(file.content);
      state.text = text;
      state.classes = ghbParseClasses(text);
      stat(`${state.repo} · ${path} · ${state.classes.length} class${state.classes.length === 1 ? "" : "es"}`);
      listEl().innerHTML = state.classes.length ? state.classes.map((c, i) =>
        `<button type="button" class="stdlib-item" data-i="${i}" role="option">
           <span class="stdlib-name">${esc(c.name)}</span><span class="stdlib-kind-tag">class</span>
           <span class="stdlib-sig">${esc(c.sig)}</span></button>`).join("")
        : `<div class="stdlib-note">No top-level classes in this file.</div>`;
      listEl().querySelectorAll(".stdlib-item").forEach((b) => b.onclick = () => showClass(state.classes[Number(b.dataset.i)]));
    } catch (e) { stat(""); note(e.message); }
  }
  function showClass(cls) {
    const pulled = ghbExtractClass(state.text, cls.name);
    state.picked = pulled;
    const detail = detailEl();
    detail.hidden = false;
    detail.innerHTML = `<div class="stdlib-detail-head"><strong>${esc(cls.name)}</strong>
        <span class="stdlib-kind-tag">class · ${esc(state.repo)}</span>
        <button type="button" class="ghb-pull">Pull class + auto-hook</button></div>
      ${pulled.imports.length ? `<p class="stdlib-doc">Source file imports (not pulled): ${esc(pulled.imports.join(" · "))}</p>` : ""}
      <div class="ghb-conflict"></div>
      <pre class="stdlib-decl">${esc(pulled.text)}</pre>`;
    detail.querySelector(".ghb-pull").onclick = () => pullClass(pulled);
    detail.scrollIntoView({ block: "nearest" });
  }
  async function pullClass(pulled, force = false) {
    const dest = `github/${state.repo.replace("/", "-")}/${state.file}`;
    const header = `// Pulled from https://github.com/${state.repo}/blob/${state.branch}/${state.file}\n`;
    const incoming = header + pulled.text + "\n";
    if (!force) {
      let existing = null;
      try { const r = await wsExec("fs_read", { path: dest }); if (!r.binary) existing = r.content ?? ""; } catch { /* new file */ }
      if (ghbPullDecision(existing, incoming) === "confirm") {
        const box = detailEl().querySelector(".ghb-conflict");
        box.innerHTML = `<p class="stdlib-doc"><strong>${esc(dest)}</strong> already exists and differs (local edits?). Overwrite it with the pulled class?</p>
          <div class="stdlib-controls">
            <button type="button" data-pull="overwrite">Overwrite local copy</button>
            <button type="button" data-pull="cancel">Cancel pull</button>
          </div>`;
        box.querySelector('[data-pull="overwrite"]').onclick = () => pullClass(pulled, true);
        box.querySelector('[data-pull="cancel"]').onclick = () => { box.innerHTML = ""; stat("pull cancelled — local copy kept"); };
        box.scrollIntoView({ block: "nearest" });
        return;
      }
    }
    try {
      await wsExec("fs_write", { path: dest, content: incoming });
    } catch (e) { stat("pull failed: " + e.message); return; }
    const ed = document.querySelector("#wi-ed");
    let currentPath = "";
    try { currentPath = wsp.editing || ""; } catch { /* workspace not open */ }
    if (!ed || !currentPath || currentPath === dest) {
      stat(`pulled ${pulled.name} → ${dest} (open a file to auto-hook the import)`);
      globalThis.wsRefresh?.(true);
      return;
    }
    const conflict = ghbConflict(ed.value, pulled.name);
    const apply = (mode) => {
      const hooked = ghbHook(ed.value, { name: pulled.name, repo: state.repo, importPath: ghbRelativeImport(currentPath, dest), mode });
      ed.value = hooked.text;
      ed.dispatchEvent(new Event("input", { bubbles: true }));
      stat(`pulled ${pulled.name} → ${dest} · hooked into ${currentPath} as ${hooked.usage}`);
      globalThis.wsRefresh?.(true);
      panel.hidden = true;
      ed.focus();
    };
    if (!conflict) { apply("plain"); return; }
    const box = detailEl().querySelector(".ghb-conflict");
    box.innerHTML = `<p class="stdlib-doc">Name conflict: <strong>${esc(pulled.name)}</strong> already exists in ${esc(currentPath)} (${esc(conflict)}). Which takes precedence?</p>
      <div class="stdlib-controls">
        <button type="button" data-mode="pulled">Pulled wins (existing → Local${esc(pulled.name)})</button>
        <button type="button" data-mode="existing">Existing wins (pulled aliased)</button>
        <button type="button" data-mode="namespaces">Both namespaces</button>
      </div>`;
    box.querySelectorAll("button").forEach((b) => b.onclick = () => apply(b.dataset.mode));
    box.scrollIntoView({ block: "nearest" });
  }
}
