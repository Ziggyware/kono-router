// Linked GitHub repositories, per chat. Linking a repo copies its
// source into this chat's workspace under github/<owner>-<repo>/, so
// the agent sees it with the normal fs tools (and RAG live-indexing),
// the files show in the editor file view, and local copies are
// editable like any workspace file. Several repos can be linked to
// one chat; each chat keeps its own list. Refresh re-pulls upstream
// but never overwrites a locally modified copy.
const GHL_MAX_FILES = 300, GHL_MAX_BYTES = 262144, GHL_MAX_REPOS = 8;
const GHL_SKIP_DIR = /(^|\/)(node_modules|\.git|dist|build|out|target|vendor|\.next|coverage)(\/|$)/;
const GHL_TEXT = /\.(?:[cm]?[jt]s|[jt]sx|json|jsonc|md|txt|html?|css|scss|py|rb|go|rs|java|kt|cs|c|h|cpp|cxx|hpp|swift|php|sh|ps1|ya?ml|toml|xml|sql|glsl|hlsl|wgsl|vue|svelte|lock|cfg|ini|env\.example)$/i;
const GHL_TEXT_NAME = /(^|\/)(Dockerfile|Makefile|README|LICENSE|CHANGELOG|\.gitignore|\.env\.example)[^/]*$/i;

function ghlRepoDir(repo) { return "github/" + String(repo).replace("/", "-"); }
// Reject dot-segments ("../user" would normalize the API path away from
// /repos/…) and branch names git itself refuses.
function ghlValidRepo(repo) {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)$/.exec(String(repo || ""));
  return Boolean(m) && !/^\.{1,2}$/.test(m[2]);
}
function ghlValidBranch(branch) {
  const b = String(branch || "");
  return b.length > 0 && b.length <= 255 && !/^[\/-]|\.\.|[~^:?*[\\\s]|\.lock$|\/$|\.$|@\{|^@$/.test(b);
}
const GHL_SECRET_NAME = /(^|\/)(credentials(\.json)?|\.npmrc|\.netrc|id_rsa[^/]*|id_ed25519[^/]*|[^/]+\.(?:pem|key|p12|pfx))$/i;
function ghlHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}
function ghlSelectFiles(tree) {
  const all = (tree ?? []).filter((n) => n && n.type === "blob" && typeof n.path === "string");
  const eligible = [], skipped = { binary: 0, large: 0, vendor: 0, overCap: 0, secret: 0 };
  for (const n of all) {
    if (GHL_SKIP_DIR.test(n.path)) { skipped.vendor++; continue; }
    if (GHL_SECRET_NAME.test(n.path)) { skipped.secret++; continue; }
    if ((n.size ?? 0) > GHL_MAX_BYTES) { skipped.large++; continue; }
    if (!GHL_TEXT.test(n.path) && !GHL_TEXT_NAME.test(n.path)) { skipped.binary++; continue; }
    eligible.push(n);
  }
  let picked = eligible;
  if (eligible.length > GHL_MAX_FILES) {
    // Over cap, keep entry/config + source over tests/docs instead of
    // whatever the tree order happened to reach first.
    const rank = (path) =>
      /(^|\/)(package\.json|deno\.json|index\.html?|main\.[a-z]+|src\/(?:main|index|app)\.[a-z]+)$/i.test(path) ? 0
      : /^(?:src|lib|app)\//.test(path) ? 1
      : /(^|\/)(?:tests?|__tests__|spec|docs?)\//i.test(path) || /\.(?:test|spec)\.[a-z]+$/i.test(path) ? 3
      : /\.md$/i.test(path) ? 4 : 2;
    const keep = new Set([...eligible].sort((a, b) => rank(a.path) - rank(b.path)).slice(0, GHL_MAX_FILES));
    picked = eligible.filter((n) => keep.has(n));
    skipped.overCap = eligible.length - picked.length;
  }
  return { files: picked, skipped, total: all.length };
}
// Dedupe by repo (re-linking replaces branch/count), newest last, cap.
function ghlMergeLinked(list, entry) {
  const out = (Array.isArray(list) ? list : []).filter((r) => r && r.repo !== entry.repo);
  out.push(entry);
  return out.slice(-GHL_MAX_REPOS);
}
function ghlSanitizeLinked(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((r) => r && ghlValidRepo(r.repo))
    .map((r) => ({ repo: r.repo, branch: ghlValidBranch(r.branch) ? String(r.branch) : "main", dir: ghlRepoDir(r.repo), files: Number(r.files) || 0, linkedAt: Number(r.linkedAt) || 0 }))
    .slice(-GHL_MAX_REPOS);
}
// .gitignore matching (same semantics as toolbox/gitignore.ts):
// comments, negation, dir-only, anchored vs basename, *, ?, **,
// nested files scoped to their directory, last match wins.
function ghlGlobRegex(pattern, anchored) {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") { out += "(?:.*/)?"; i += 2; } else { out += ".*"; i += 1; }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if ("\\^$.|+(){}[]".includes(c)) out += "\\" + c;
    else out += c;
  }
  return new RegExp(anchored ? "^" + out + "$" : "(^|/)" + out + "$");
}
function ghlParseGitignore(text, base = "") {
  const rules = [];
  for (let line of String(text).split(/\r?\n/)) {
    if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
    else if (line.startsWith("#")) continue;
    line = line.replace(/\s+$/, "");
    if (!line.trim()) continue;
    let negated = false;
    if (line.startsWith("!")) { negated = true; line = line.slice(1); }
    let dirOnly = false;
    if (line.endsWith("/")) { dirOnly = true; line = line.slice(0, -1); }
    if (!line) continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (line) rules.push({ base, negated, dirOnly, regex: ghlGlobRegex(line, anchored) });
  }
  return rules;
}
function ghlIsIgnored(path, rules, isDir = false) {
  let ignored = false;
  for (const rule of rules) {
    let rel = path;
    if (rule.base) {
      if (!path.startsWith(rule.base + "/")) continue;
      rel = path.slice(rule.base.length + 1);
    }
    const parts = rel.split("/");
    for (let n = 1; n <= parts.length; n++) {
      if (rule.dirOnly && !(n < parts.length || isDir)) continue;
      if (rule.regex.test(parts.slice(0, n).join("/"))) { ignored = !rule.negated; break; }
    }
  }
  return ignored;
}
function ghlRulesFrom(files) {
  return files.filter((f) => f.path === ".gitignore" || f.path.endsWith("/.gitignore"))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length)
    .flatMap((f) => ghlParseGitignore(f.text, f.path === ".gitignore" ? "" : f.path.slice(0, -11)));
}
globalThis.githubLinkedCore = { ghlRepoDir, ghlHash, ghlSelectFiles, ghlMergeLinked, ghlSanitizeLinked, GHL_MAX_FILES, ghlParseGitignore, ghlIsIgnored, ghlRulesFrom, ghlValidRepo, ghlValidBranch };

if (typeof document !== "undefined") {
  const escG = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const linkedOf = () => {
    const cs = typeof activeConvState === "function" ? activeConvState() : null;
    if (!cs) return [];
    cs.linkedRepos = ghlSanitizeLinked(cs.linkedRepos);
    return cs.linkedRepos;
  };
  const stat = (t) => { const el = document.querySelector("#gh-stat"); if (el) el.textContent = t; };

  function paintLinkedRepos() {
    let bar = document.querySelector("#gh-linked-bar");
    if (!bar) {
      const composer = document.querySelector(".composer");
      if (!composer) return;
      bar = document.createElement("div");
      bar.id = "gh-linked-bar";
      bar.setAttribute("aria-label", "GitHub repositories linked to this chat");
      bar.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;padding:0 4px";
      composer.insertBefore(bar, composer.querySelector(".wrapc"));
      bar.addEventListener("click", (e) => {
        const chip = e.target.closest("[data-ghl]");
        if (!chip) return;
        const entry = linkedOf().find((r) => r.repo === chip.dataset.ghl);
        if (!entry) return;
        if (e.target.closest("[data-ghl-refresh]")) { linkGithubRepo(entry.repo, entry.branch); return; }
        if (e.target.closest("[data-ghl-unlink]")) { unlinkGithubRepo(entry.repo); return; }
        globalThis.openWorkspace?.(null, "files");
        globalThis.wsRefresh?.(true);
        toast(`${entry.repo} local copy: ${entry.dir}/ — edit files there`);
      });
    }
    const linked = linkedOf();
    bar.hidden = !linked.length;
    bar.innerHTML = linked.map((r) =>
      `<span class="gh-linked-chip" data-ghl="${escG(r.repo)}" title="Linked to this chat · local copy ${escG(r.dir)}/ · click to show in file view" style="display:inline-flex;gap:4px;align-items:center;border:1px solid var(--ui-border,#334);border-radius:4px;padding:0 4px;font-size:11.5px">
        <button type="button" data-ghl-open style="background:none;border:0;color:inherit;cursor:pointer;padding:0">⎇ ${escG(r.repo)}@${escG(r.branch)} · ${r.files} files</button>
        <button type="button" data-ghl-refresh aria-label="Refresh ${escG(r.repo)} from GitHub (keeps local edits)" title="Refresh from GitHub — locally modified copies are kept" style="background:none;border:0;color:inherit;cursor:pointer;padding:0">↻</button>
        <button type="button" data-ghl-unlink aria-label="Unlink ${escG(r.repo)} from this chat" title="Unlink (local copies stay in the workspace)" style="background:none;border:0;color:inherit;cursor:pointer;padding:0">×</button>
      </span>`).join("");
  }
  globalThis.paintLinkedRepos = paintLinkedRepos;

  function unlinkGithubRepo(repo) {
    const cs = typeof activeConvState === "function" ? activeConvState() : null;
    if (!cs) return;
    cs.linkedRepos = linkedOf().filter((r) => r.repo !== repo);
    if (typeof saveOpenConvsLocal === "function") saveOpenConvsLocal();
    paintLinkedRepos();
    toast(`unlinked ${repo} — local copies stay under ${ghlRepoDir(repo)}/`);
  }
  globalThis.unlinkGithubRepo = unlinkGithubRepo;

  async function linkGithubRepo(repo, branch) {
    repo = String(repo || "").trim();
    branch = String(branch || "main").trim() || "main";
    if (!ghlValidRepo(repo) || !ghlValidBranch(branch)) { stat("set a valid owner/repo and branch first"); return null; }
    const cs = typeof activeConvState === "function" ? activeConvState() : null;
    const dir = ghlRepoDir(repo);
    stat(`linking ${repo}@${branch}…`);
    try {
      // Previous manifest: hashes of what we last wrote, so refresh
      // can tell a locally edited copy from an untouched one.
      let prev = {};
      try {
        const m = await wsReadFull(`${dir}/.kono-repo.json`);
        prev = JSON.parse(m.content || "{}").hashes || {};
      } catch { /* first link */ }
      const tree = await ghApi(`/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      const selected = ghlSelectFiles(tree.tree);
      const skipped = selected.skipped, total = selected.total;
      // Respect the repo's .gitignore files (root + nested).
      const ignoreTexts = [];
      for (const node of (tree.tree ?? []).filter((n) => n.type === "blob" && (n.path === ".gitignore" || n.path.endsWith("/.gitignore")))) {
        try {
          const f = await ghApi(`/repos/${repo}/contents/${ghPath(node.path)}?ref=${encodeURIComponent(branch)}`);
          if (f.encoding === "base64") ignoreTexts.push({ path: node.path, text: b64decodeText(f.content) });
        } catch { /* unreadable .gitignore: no rules from it */ }
      }
      const ignoreRules = ghlRulesFrom(ignoreTexts);
      const files = selected.files.filter((n) => {
        if (n.path === ".gitignore" || n.path.endsWith("/.gitignore")) return true;
        if (ignoreRules.length && ghlIsIgnored(n.path, ignoreRules)) { skipped.gitignored = (skipped.gitignored || 0) + 1; return false; }
        return true;
      });
      if (!files.length) throw new Error(`no source files found in ${repo}@${branch}`);
      const writes = [], hashes = {};
      let kept = 0, done = 0;
      for (const node of files) {
        const file = await ghApi(`/repos/${repo}/contents/${ghPath(node.path)}?ref=${encodeURIComponent(branch)}`);
        done++;
        stat(`linking ${repo}… ${done}/${files.length}`);
        if (file.encoding !== "base64" || typeof file.content !== "string") { skipped.binary++; continue; }
        const content = b64decodeText(file.content);
        if (content.includes("\0")) { skipped.binary++; continue; }
        const dest = `${dir}/${node.path}`;
        hashes[node.path] = ghlHash(content);
        if (prev[node.path]) {
          try {
            const local = await wsReadFull(dest);
            if (!local.binary && ghlHash(local.content ?? "") !== prev[node.path]) { kept++; hashes[node.path] = prev[node.path]; continue; }
          } catch { /* deleted locally: restore it */ }
        }
        writes.push({ name: "fs_write", args: { path: dest, content } });
      }
      // Files deleted upstream: remove the local copy only when it is
      // byte-identical to what we last wrote; local edits are kept.
      let removed = 0;
      if (!tree.truncated) {
        const upstream = new Set(files.map((n) => n.path));
        for (const old of Object.keys(prev)) {
          if (upstream.has(old)) continue;
          try {
            const local = await wsReadFull(`${dir}/${old}`);
            if (!local.binary && ghlHash(local.content ?? "") === prev[old]) {
              writes.push({ name: "fs_delete", args: { path: `${dir}/${old}` } });
              removed++;
            } else kept++;
          } catch { /* already gone locally */ }
        }
      }
      const entry = { repo, branch, dir, files: writes.filter((w) => w.name === "fs_write").length + kept, linkedAt: Date.now() };
      writes.push({ name: "fs_write", args: { path: `${dir}/.kono-repo.json`, content: JSON.stringify({ ...entry, source: `https://github.com/${repo}`, hashes }, null, 1) + "\n" } });
      await wsExecMany(writes);
      if (cs) {
        cs.linkedRepos = ghlMergeLinked(linkedOf(), entry);
        if (typeof saveOpenConvsLocal === "function") saveOpenConvsLocal();
      }
      paintLinkedRepos();
      globalThis.wsRefresh?.(true);
      const skipNote = skipped.binary + skipped.large + skipped.vendor + skipped.overCap + (skipped.secret || 0) + (skipped.gitignored || 0)
        ? ` · skipped ${skipped.binary} binary, ${skipped.large} large, ${skipped.vendor} vendor, ${skipped.secret || 0} credential-named, ${skipped.gitignored || 0} gitignored${skipped.overCap ? `, ${skipped.overCap} over ${GHL_MAX_FILES}-file cap` : ""}` : "";
      stat(`linked ${repo}@${branch}: ${entry.files} files → ${dir}/ of ${total}${kept ? ` · kept ${kept} locally modified` : ""}${removed ? ` · removed ${removed} deleted upstream` : ""}${skipNote}${tree.truncated ? " · GitHub tree truncated" : ""}`);
      toast(`linked ${repo} to this chat (${entry.files} files)`);
      return entry;
    } catch (e) {
      stat("link failed: " + e.message);
      toast("link failed: " + e.message, true);
      return null;
    }
  }
  globalThis.linkGithubRepo = linkGithubRepo;

  // Search file contents in a GitHub project: one specific repo, or
  // every repo linked to this chat / the signed-in user's repos
  // (repo=""). Uses GitHub code search; falls back to scanning the
  // repo tree + contents (respecting .gitignore) when code search is
  // unavailable (no token / not indexed yet).
  async function searchGithubContents(query, repo = "", branch = "main") {
    query = String(query || "").trim();
    if (!query) return [];
    const cs = typeof activeConvState === "function" ? activeConvState() : null;
    const repos = repo ? [{ repo, branch }]
      : (cs?.linkedRepos?.length ? cs.linkedRepos.map((r) => ({ repo: r.repo, branch: r.branch }))
        : (await ghApi("/user/repos?per_page=30&sort=updated")).map((r) => ({ repo: r.full_name, branch: r.default_branch || "main" })));
    const hits = [];
    for (const { repo: r, branch: b } of repos) {
      try {
        const data = await ghApi(`/search/code?q=${encodeURIComponent(query)}+repo:${r}&per_page=50`);
        for (const item of data.items ?? []) {
          hits.push({ repo: r, path: item.path, text: (item.text_matches?.[0]?.fragment || "").replace(/\s+/g, " ").slice(0, 200) });
        }
        if (data.items?.length) continue;
        throw new Error("no code-search hits; scanning tree");
      } catch (searchErr) {
        // Auth/rate-limit failures would only get worse by scanning
        // every file through the contents API; surface them instead.
        if (/GitHub (401|403|429)\b/.test(searchErr.message) && !/no code-search/.test(searchErr.message)) {
          hits.push({ repo: r, path: "", text: "search failed: " + searchErr.message });
          continue;
        }
        try {
          const tree = await ghApi(`/repos/${r}/git/trees/${encodeURIComponent(b)}?recursive=1`);
          const { files } = ghlSelectFiles(tree.tree);
          const ignoreTexts = [];
          for (const node of (tree.tree ?? []).filter((n) => n.type === "blob" && (n.path === ".gitignore" || n.path.endsWith("/.gitignore")))) {
            try {
              const f = await ghApi(`/repos/${r}/contents/${ghPath(node.path)}?ref=${encodeURIComponent(b)}`);
              if (f.encoding === "base64") ignoreTexts.push({ path: node.path, text: b64decodeText(f.content) });
            } catch { /* ignore */ }
          }
          const rules = ghlRulesFrom(ignoreTexts);
          const q = query.toLowerCase();
          for (const node of files) {
            if (hits.length >= 200) break;
            if (rules.length && ghlIsIgnored(node.path, rules)) continue;
            const f = await ghApi(`/repos/${r}/contents/${ghPath(node.path)}?ref=${encodeURIComponent(b)}`);
            if (f.encoding !== "base64") continue;
            const lines = b64decodeText(f.content).split("\n");
            lines.forEach((line, i) => {
              if (line.toLowerCase().includes(q) && hits.length < 200) {
                hits.push({ repo: r, path: node.path, line: i + 1, text: line.trim().slice(0, 200) });
              }
            });
          }
        } catch (e) {
          hits.push({ repo: r, path: "", text: "search failed: " + e.message });
        }
      }
    }
    return hits;
  }
  globalThis.searchGithubContents = searchGithubContents;

  // Link button beside the existing GitHub sync controls; uses the
  // repo/branch fields already there.
  const browse = document.querySelector("#gh-browse");
  if (browse && !browse._wired) { browse._wired = true; browse.addEventListener("click", () => globalThis.openGithubBrowser?.()); }
  if (browse && !document.querySelector("#gh-link")) {
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "btn q"; btn.id = "gh-link";
    btn.textContent = "Link repo to chat";
    btn.title = "Copy this repo's source into this chat's workspace (github/<owner>-<repo>/). Link several; each chat keeps its own list.";
    btn.onclick = () => { ghSave(); const c = ghCfg(); linkGithubRepo(c.repo, c.branch); };
    browse.after(btn);
    const row = document.createElement("div");
    row.className = "row";
    row.style.cssText = "gap:8px;margin-top:4px";
    row.innerHTML = `<input id="gh-search-q" class="tool-form-in grow" placeholder="Search file contents in GitHub project…" spellcheck="false" aria-label="Search GitHub file contents">
      <button type="button" class="btn q" id="gh-search-repo" title="Search contents of the repo above">Search repo</button>
      <button type="button" class="btn q" id="gh-search-all" title="Search contents of every repo linked to this chat (or your repos)">Search all my repos</button>`;
    const results = document.createElement("div");
    results.id = "gh-search-results";
    results.style.cssText = "display:grid;gap:4px;margin-top:4px;font-size:11.5px";
    btn.closest("form")?.append(row, results);
    const runGhSearch = async (specific) => {
      ghSave();
      const c = ghCfg();
      const q = row.querySelector("#gh-search-q").value.trim();
      if (!q) { stat("enter a search query"); return; }
      stat(`searching GitHub contents for “${q}”…`);
      results.innerHTML = "";
      const hits = await searchGithubContents(q, specific ? c.repo : "", c.branch);
      stat(`${hits.length} GitHub content match${hits.length === 1 ? "" : "es"}`);
      results.innerHTML = hits.length ? hits.map((h) =>
        `<div><strong>${escG(h.repo)}</strong> ${escG(h.path)}${h.line ? ":" + h.line : ""} <span class="dim">${escG(h.text || "")}</span></div>`).join("")
        : `<div class="dim">No matches.</div>`;
    };
    row.querySelector("#gh-search-repo").onclick = () => runGhSearch(true);
    row.querySelector("#gh-search-all").onclick = () => runGhSearch(false);
    row.querySelector("#gh-search-q").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); runGhSearch(true); } });
  }
  paintLinkedRepos();
}
