// Solution view: the workspace as a solution of projects — the root
// project, each linked GitHub repo (github/<owner>-<repo>/), and any
// top-level folder carrying a project marker. Selecting a project
// loads it in the editor: file view filtered to the project, its
// entry file opened, preview entry set when it has one.
const SOL_MARKER = /(^|\/)(package\.json|deno\.json|index\.html?|main\.[a-z]+|[^/]+\.(?:sln|csproj|fsproj))$/i;
const SOL_ENTRY_RANK = [
  /(^|\/)index\.html?$/i, /(^|\/)src\/main\.[a-z]+$/i, /(^|\/)main\.[a-z]+$/i,
  /(^|\/)src\/index\.[a-z]+$/i, /(^|\/)index\.[a-z]+$/i, /(^|\/)app\.[a-z]+$/i,
  /(^|\/)README[^/]*$/i,
];
function solEntry(files) {
  const paths = files.map((f) => f.path).filter((p) => !p.endsWith(".kono-repo.json"));
  for (const re of SOL_ENTRY_RANK) {
    const hit = paths.filter((p) => re.test(p)).sort((a, b) => a.split("/").length - b.split("/").length)[0];
    if (hit) return hit;
  }
  return paths.filter((p) => /\.(?:[cm]?[jt]s|[jt]sx|py|cs|go|rs|java|html?|md)$/i.test(p)).sort()[0] || paths.sort()[0] || "";
}
function solProjects(files, linked = []) {
  const all = (files ?? []).filter((f) => f && typeof f.path === "string");
  const linkedByDir = new Map((linked ?? []).map((r) => [r.dir, r]));
  const groups = new Map();
  const add = (dir, file) => {
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(file);
  };
  for (const f of all) {
    const gh = /^github\/([^/]+)\//.exec(f.path);
    if (gh) { add("github/" + gh[1], f); continue; }
    const top = f.path.includes("/") ? f.path.split("/")[0] : "";
    add(top, f);
  }
  // Plain folders fold into the root project before counting. A folder
  // is a project only when its marker sits at the folder root — a
  // nested docs/index.html or assets/package.json does not promote
  // the whole folder. Root exists even if every file is in folders.
  if (!groups.has("")) groups.set("", []);
  for (const [dir, group] of [...groups]) {
    const markerAtRoot = group.some((f) => {
      const rel = f.path.slice(dir.length + 1);
      return !rel.includes("/") && SOL_MARKER.test(rel);
    });
    if (dir && !dir.startsWith("github/") && !markerAtRoot) {
      groups.get("").push(...group);
      groups.delete(dir);
    }
  }
  if (!groups.get("").length && groups.size > 1) groups.delete("");
  const projects = [];
  for (const [dir, group] of groups) {
    const isRepo = dir.startsWith("github/");
    const linkedRepo = linkedByDir.get(dir);
    projects.push({
      dir,
      name: linkedRepo ? linkedRepo.repo : dir === "" ? "Workspace (root)" : dir.replace(/^github\//, ""),
      kind: linkedRepo ? `GitHub repo @${linkedRepo.branch}` : isRepo ? "GitHub copy" : dir === "" ? "root project" : "folder project",
      files: group.length,
      entry: solEntry(group),
    });
  }
  return projects.sort((a, b) => (a.dir === "" ? -1 : b.dir === "" ? 1 : a.name.localeCompare(b.name)));
}
// Search scopes: project = selected project only; solution = every
// project in the workspace; chat = repos linked to this chat plus
// this chat's messages; all = every level (files + messages).
function solScopePrefixes(scope, selected, linked = []) {
  // Empty list = nothing in scope (no project selected / no repos
  // linked); callers must not widen it to the whole workspace.
  if (scope === "project") return selected == null ? [] : [selected];
  if (scope === "chat") return (linked ?? []).map((r) => r.dir).filter(Boolean);
  return [""]; // solution / all: whole workspace
}
function solInScope(path, prefixes) {
  return prefixes.some((p) => p === "" ? true : path === p || path.startsWith(p + "/"));
}
function solFileMatches(files, query, prefixes) {
  const q = String(query).toLowerCase();
  return (files ?? []).filter((f) => f && solInScope(f.path, prefixes) && f.path.toLowerCase().includes(q))
    .slice(0, 100).map((f) => ({ path: f.path, line: 0, text: "file name match" }));
}
function solMessageMatches(messages, query) {
  const q = String(query).toLowerCase(), out = [];
  (messages ?? []).forEach((m, i) => {
    const text = typeof m?.content === "string" ? m.content
      : Array.isArray(m?.content) ? m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n") : "";
    const hay = text.toLowerCase();
    for (let at = hay.indexOf(q); at >= 0 && out.length < 50; at = hay.indexOf(q, at + q.length)) {
      out.push({ message: i, role: m.role || "", text: text.slice(Math.max(0, at - 40), at + q.length + 80).replace(/\s+/g, " ") });
    }
  });
  return out.slice(0, 50);
}
globalThis.solutionViewCore = { solProjects, solEntry, solScopePrefixes, solInScope, solFileMatches, solMessageMatches };

if (typeof document !== "undefined") {
  const escS = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  let panel = null;
  const selectedDir = () => {
    const cs = typeof activeConvState === "function" ? activeConvState() : null;
    return cs?.solutionProject ?? null;
  };

  async function loadProject(project) {
    const cs = typeof activeConvState === "function" ? activeConvState() : null;
    if (cs) {
      cs.solutionProject = project.dir;
      if (typeof saveOpenConvsLocal === "function") saveOpenConvsLocal();
    }
    globalThis.openWorkspace?.(null, "code");
    const fq = document.querySelector("#wsp-fq");
    if (fq) {
      fq.value = project.dir ? project.dir + "/" : "";
      fq.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (project.entry && /\.html?$/i.test(project.entry)) {
      const sel = document.querySelector("#wsp-entry");
      if (sel && [...sel.options].some((o) => o.value === project.entry)) {
        sel.value = project.entry;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    if (panel) panel.hidden = true;
    if (project.entry && typeof wspEdit === "function") await wspEdit(project.entry);
    toast(`loaded project ${project.name}${project.entry ? " · " + project.entry : ""}`);
  }
  globalThis.loadSolutionProject = loadProject;

  async function runSearch() {
    const q = panel.querySelector(".sol-q").value.trim();
    const scope = panel.querySelector(".sol-scope").value;
    const stat = panel.querySelector(".sol-stat"), list = panel.querySelector(".sol-list");
    if (!q) { openSolutionView(); return; }
    stat.textContent = `searching ${scope}…`;
    try {
      const cs = typeof activeConvState === "function" ? activeConvState() : null;
      const prefixes = solScopePrefixes(scope, selectedDir(), cs?.linkedRepos ?? []);
      let files = typeof wsFiles !== "undefined" ? wsFiles : [];
      if (!files.length) files = (await wsExec("fs_list", { limit: 1000 })).files ?? [];
      void files;
      // Name + content search via search_contents (respects
      // .gitignore server-side), one call per prefix.
      const nameHits = [], contentHits = [];
      for (const prefix of prefixes) {
        const r = await wsExec("search_contents", {
          query: q, scope: prefix ? "project" : "all", path: prefix, limit: 100,
        });
        for (const m of r.name_matches ?? []) {
          if (!nameHits.some((h) => h.path === m.path)) nameHits.push({ path: m.path, line: 0, text: "file name match" });
        }
        for (const m of r.content_matches ?? []) {
          if (!contentHits.some((h) => h.path === m.path && h.line === m.line)) contentHits.push(m);
        }
      }
      const msgHits = (scope === "chat" || scope === "all") ? solMessageMatches(cs?.conv?.messages ?? [], q) : [];
      stat.textContent = `${scope}: ${nameHits.length} file name · ${contentHits.length} content · ${msgHits.length} message matches`;
      const rows = [
        ...nameHits.map((h) => ({ ...h, tag: "file" })),
        ...contentHits.map((h) => ({ ...h, tag: "content" })),
        ...msgHits.map((h) => ({ path: "", line: 0, text: h.text, tag: `chat ${h.role}` })),
      ];
      list.innerHTML = rows.length ? rows.map((h, i) =>
        `<button type="button" class="stdlib-item" data-i="${i}" role="option">
           <span class="stdlib-name">${escS(h.path ? h.path + (h.line ? ":" + h.line : "") : h.tag)}</span>
           <span class="stdlib-kind-tag">${escS(h.tag)}</span>
           <span class="stdlib-sig">${escS(h.text || "")}</span></button>`).join("")
        : `<div class="stdlib-note">No matches at ${escS(scope)} level${scope === "chat" && !prefixes.length ? " — no repos linked to this chat" : scope === "project" && !prefixes.length ? " — select a project first" : ""}.</div>`;
      list.querySelectorAll(".stdlib-item").forEach((b) => b.onclick = async () => {
        const h = rows[Number(b.dataset.i)];
        if (!h.path) { panel.hidden = true; return; }
        panel.hidden = true;
        globalThis.openWorkspace?.(null, "code");
        if (typeof wspEdit === "function") await wspEdit(h.path, false, h.line ? { line: h.line } : null);
      });
    } catch (e) {
      stat.textContent = "";
      list.innerHTML = `<div class="stdlib-note">${escS(e.message)}</div>`;
    }
  }
  globalThis.solutionSearch = runSearch;

  async function openSolutionView() {
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "stdlib-panel sol-panel";
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-label", "Solution view — select a project to load in the editor");
      panel.innerHTML = `
        <div class="stdlib-head"><strong>Solution</strong><span class="stdlib-count sol-stat"></span>
          <button type="button" class="stdlib-close" aria-label="Close solution view">×</button></div>
        <div class="stdlib-controls">
          <input class="stdlib-q sol-q" type="search" placeholder="Search file names + contents…" aria-label="Search files and contents" autocomplete="off" spellcheck="false">
          <select class="sol-scope" aria-label="Search level">
            <option value="all">All levels</option>
            <option value="solution">Solution</option>
            <option value="project">Project</option>
            <option value="chat">Chat</option>
          </select>
          <button type="button" class="sol-search">Search</button>
        </div>
        <div class="stdlib-list sol-list" role="listbox" aria-label="Projects in this solution"></div>`;
      document.body.appendChild(panel);
      panel.querySelector(".stdlib-close").onclick = () => { panel.hidden = true; };
      panel.addEventListener("keydown", (e) => { if (e.key === "Escape") panel.hidden = true; });
      panel.querySelector(".sol-search").onclick = () => runSearch();
      panel.querySelector(".sol-q").addEventListener("keydown", (e) => { if (e.key === "Enter") runSearch(); });
      panel.querySelector(".sol-q").addEventListener("input", (e) => { if (!e.target.value.trim()) openSolutionView(); });
    }
    panel.hidden = false;
    const stat = panel.querySelector(".sol-stat"), list = panel.querySelector(".sol-list");
    stat.textContent = "loading projects…";
    try {
      let files = typeof wsFiles !== "undefined" ? wsFiles : [];
      if (!files.length) files = (await wsExec("fs_list", { limit: 1000 })).files ?? [];
      const cs = typeof activeConvState === "function" ? activeConvState() : null;
      const projects = solProjects(files, cs?.linkedRepos ?? []);
      const sel = selectedDir();
      stat.textContent = `${projects.length} project${projects.length === 1 ? "" : "s"} · select to load in editor`;
      list.innerHTML = projects.length ? projects.map((p, i) =>
        `<button type="button" class="stdlib-item" data-i="${i}" role="option" aria-selected="${p.dir === sel}">
           <span class="stdlib-name">${p.dir === sel ? "● " : ""}${escS(p.name)}</span>
           <span class="stdlib-kind-tag">${escS(p.kind)}</span>
           <span class="stdlib-sig">${p.files} files${p.entry ? " · entry " + escS(p.entry) : ""}</span></button>`).join("")
        : `<div class="stdlib-note">No files yet — link a GitHub repo or create a file.</div>`;
      list.querySelectorAll(".stdlib-item").forEach((b) => b.onclick = () => loadProject(projects[Number(b.dataset.i)]));
    } catch (e) {
      stat.textContent = "";
      list.innerHTML = `<div class="stdlib-note">${escS(e.message)}</div>`;
    }
  }
  globalThis.openSolutionView = openSolutionView;

  const newBtn = document.querySelector("#wsp-f-new");
  if (newBtn && !document.querySelector("#wsp-solution")) {
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "wsp-icon-btn"; btn.id = "wsp-solution";
    btn.title = "Solution view — select a project to load in the editor";
    btn.setAttribute("aria-label", "Solution view");
    btn.textContent = "▦";
    btn.onclick = () => openSolutionView();
    newBtn.before(btn);
  }
}
