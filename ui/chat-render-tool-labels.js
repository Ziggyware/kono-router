// Tool-row descriptors: WHAT happened, never a bare tool name and never
// "Used X" — "add 3 pending Run checks and tests until clean",
// "fs_list (src/) 2 folders, 3 files", "fs_read (x.ts) error: not found".
// Computed at render time from stored arguments/result, so live rows and
// reloaded transcripts (including rows persisted before descriptors
// existed) all describe themselves, no migration. Split out of
// ui/chat-render-tools.js for the 24 KB cohesive ceiling; loaded right
// after it. Classic script: called at paint time by the timeline slices.
// ---- tool descriptors ----
/** Tool-row descriptor: WHAT happened, never a bare tool name and never
 *  "Used X". Format: `<verb/tool> (<key arg>) <result summary>`, computed
 *  at render time from the stored arguments/result — so live rows and
 *  reloaded transcripts (including rows persisted before descriptors
 *  existed) all describe themselves, no migration. Errors ride in the
 *  descriptor: `fs_read (x.ts) error: no such file`. */
function _descParse(value) {
  if (value == null) return null;
  if (typeof value === "object") return value;
  if (typeof value !== "string") return null;
  try { const p = JSON.parse(value); return p && typeof p === "object" ? p : null; } catch { return null; }
}
function _descClip(text, cap = 56) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > cap ? s.slice(0, cap - 1) + "…" : s;
}
function _descNum(v) { return Number.isFinite(v) ? v : null; }
function _descCount(n, word) {
  if (n === 1) return `${n} ${word}`;
  return `${n} ${word}${/(?:s|x|ch|sh)$/.test(word) ? "es" : "s"}`;
}
function _descBytes(n) {
  if (!Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
/** Result summary from the parsed result object: known count fields and
 *  array lengths, in the order a reader cares about. "" when unknown. */
function _descResultSummary(res, response) {
  if (res) {
    const parts = [];
    if (Array.isArray(res.dirs) && Array.isArray(res.files)) {
      parts.push(_descCount(res.dirs.length, "folder"), _descCount(res.files.length, "file"));
      return parts.join(", ");
    }
    if (Array.isArray(res.matches)) {
      const files = new Set(res.matches.map((m) => m?.path).filter(Boolean)).size;
      const count = _descNum(res.count) ?? res.matches.length;
      return `${_descCount(count, "match")}${files ? ` in ${_descCount(files, "file")}` : ""}${res.truncated ? " (truncated)" : ""}`;
    }
    for (const [field, word] of [["count", "result"], ["total", "item"], ["results", null], ["hits", null], ["collections", null], ["tasks", null], ["replacements", "replacement"], ["changed_files", "file"], ["files", null]]) {
      const v = res[field];
      if (Array.isArray(v)) return _descCount(v.length, word ?? field.replace(/s$/, ""));
      if (Number.isFinite(v) && word) return _descCount(v, word);
    }
    if (Number.isFinite(res.lines)) return _descCount(res.lines, "line");
    if (typeof res.content === "string" && res.content) return _descCount(res.content.split("\n").length, "line");
    if (Number.isFinite(res.bytes)) return _descBytes(res.bytes);
    if (Number.isFinite(res.status)) return `HTTP ${res.status}`;
    if (Number.isFinite(res.exit_code ?? res.exitCode)) return `exit ${res.exit_code ?? res.exitCode}`;
  }
  if (typeof response === "string" && response.trim()) {
    const lines = response.split("\n").length;
    return lines > 1 ? _descCount(lines, "line") : _descBytes(response.length);
  }
  return "";
}
/** First meaningful string argument, preferred keys first. */
const _DESC_ARG_KEYS = ["path", "query", "pattern", "title", "question", "url", "command", "cmd", "expression", "name", "symbol", "key", "goal", "prompt", "text", "id", "op", "action", "collection", "glob"];
function _descKeyArg(args) {
  if (!args) return "";
  for (const k of _DESC_ARG_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v;
    if (Number.isFinite(v)) return String(v);
  }
  for (const v of Object.values(args)) {
    if (typeof v === "string" && v.trim() && v.length <= 200) return v;
  }
  return "";
}
function toolDescriptor(row, opts) {
  const name = row?.name || "";
  if (!name) return "Tool call (name not saved)";
  // Output settings set to hide tool content: the descriptor must not
  // leak the arguments/result it would otherwise summarise.
  if (opts?.hidden) return name;
  const args = _descParse(row.request) ?? {};
  const res = _descParse(row.response);
  const err = row.ok === false
    ? _descClip(row.error || res?.error || "failed", 64)
    : "";
  const finish = (head, summary) => {
    if (err) return `${head} error: ${err}`;
    return summary ? `${head} ${summary}` : head;
  };
  const arg = (v) => `(${_descClip(v)})`;
  const summary = () => (row.running || row.pending ? "" : _descResultSummary(res, row.response));
  switch (name) {
    case "task": case "todo": case "plan": case "task_board": case "checklist": {
      // Row format: `${op} ${id} ${status} ${title}` — e.g.
      // "add 3 pending Run checks and tests until clean". Notes and
      // other secondary fields live in the expanded detail panel.
      const op = String(args.op ?? res?.op ?? "list");
      if (op === "add" || op === "update") {
        const rec = op === "add" ? res?.added : res?.updated;
        // Batch (ids) returns updated[]: name the first tasks, keep the row short.
        const rec0 = Array.isArray(rec) ? rec[0] : rec;
        const id = args.id ?? (Array.isArray(rec)
          ? rec.slice(0, 3).map((r) => r?.id ?? "").filter(Boolean).join(",") + (rec.length > 3 ? "…" : "")
          : rec?.id) ?? "";
        const status = args.status || rec0?.status || (op === "add" ? "pending" : "");
        const title = _descClip(args.title || rec0?.title || res?.next || "", 72);
        const head = [op, id, status, title].filter((x) => x !== "" && x != null).join(" ");
        return finish(head, "");
      }
      if (op === "clear") {
        return finish("clear", Number.isFinite(res?.cleared) ? `${_descCount(res.cleared, "task")} cleared` : "tasks");
      }
      const total = _descNum(res?.total) ?? (Array.isArray(res?.tasks) ? res.tasks.length : null);
      const ready = _descNum(res?.ready_count);
      return finish("list", total != null ? `${_descCount(total, "task")}${ready != null ? `, ${ready} ready` : ""}` : "tasks");
    }
    case "fs_list": case "list_files": case "ls": case "dir": case "glob": {
      const path = args.path || res?.prefix || "/";
      return finish(`fs_list ${arg(path)}`, summary());
    }
    case "fs_read": case "read_file": case "cat": case "open_file": case "file_read": {
      const lines = _descNum(res?.total_lines) ?? _descNum(res?.lines)
        ?? (typeof res?.content === "string" && res.content ? res.content.split("\n").length : null);
      return finish(`fs_read ${arg(args.path || res?.path || "?")}`,
        err || row.running || row.pending ? "" : lines != null ? _descCount(lines, "line") : summary());
    }
    case "fs_write": {
      const bits = [];
      if (res?.created) bits.push("created");
      if (Number.isFinite(res?.lines)) bits.push(_descCount(res.lines, "line"));
      if (Number.isFinite(res?.bytes)) bits.push(_descBytes(res.bytes));
      return finish(`fs_write ${arg(args.path || res?.path || "?")}`, bits.join(", ") || summary());
    }
    case "fs_patch": case "fs_update": case "update_file": case "patch": case "edit_file": case "apply_patch": case "str_replace": case "modify_file": case "fs_patch_symbol":
      return finish(`${name} ${arg(args.path || res?.path || "?")}`, summary());
    case "fs_grep": case "grep": case "search_files": case "search_code": case "rg":
      return finish(`fs_grep ${arg(args.pattern || res?.pattern || "?")}`, summary());
    case "fs_delete":
      return finish(`fs_delete ${arg(args.path || "?")}`, "");
    case "fs_move":
      return finish(`fs_move ${arg(`${args.from ?? args.path ?? "?"} → ${args.to ?? args.dest ?? "?"}`)}`, "");
    case "fs_outline": case "fs_read_symbol": case "fs_find_refs": case "fs_semantic": {
      const what = args.symbol || args.query || args.path || "?";
      return finish(`${name} ${arg(what)}`, summary());
    }
    case "ws_replace":
      return finish(`ws_replace ${arg(args.find ?? args.pattern ?? args.search ?? "?")}`, summary());
    case "web_search":
      return finish(`web_search ${arg(args.query || "?")}`, summary());
    case "web_fetch":
      return finish(`web_fetch ${arg(args.url || "?")}`, summary());
    case "http_request":
      return finish(`http_request ${arg(`${String(args.method ?? "GET").toUpperCase()} ${args.url ?? "?"}`)}`, summary());
    case "ask_user":
      return finish(`ask_user ${arg(args.question || args.text || "?")}`, "");
    case "memory_write": case "memory_recall": case "memory_forget": case "memory_graph":
      return finish(`${name} ${arg(args.key || args.query || args.text || "?")}`, summary());
    case "rag_search": case "workspace_rag_search":
      return finish(`${name} ${arg(args.query || "?")}`, summary());
    case "calculate": {
      const value = res?.result ?? res?.value;
      return finish(`calculate ${arg(args.expression || "?")}`, value != null ? `= ${_descClip(value, 32)}` : summary());
    }
    default: {
      const key = _descKeyArg(args);
      const op = typeof args.op === "string" && args.op && args.op !== key ? ` ${args.op}` : "";
      const head = `${name}${op}${key ? ` ${arg(key)}` : ""}`;
      // A bare name with no argument and no result still says what state
      // it is in — never just the name alone.
      if (!key && !err && !summary()) {
        if (row.running || row.pending) return `${head} (running)`;
        if (row.ok === true) return `${head} (done)`;
      }
      return finish(head, summary());
    }
  }
}
/** Semantic class for the descriptor's leading op/verb, colour-coded
 *  with the existing UI state palette: create/add/write green (--ok),
 *  update/patch/move amber (--warn), delete/clear red (--bad),
 *  read/list/search blue (--blue). Null when no op is recognisable. */
const _DESC_OP_CLASS = {
  add: "tl-op-ok", create: "tl-op-ok", write: "tl-op-ok", insert: "tl-op-ok",
  update: "tl-op-warn", patch: "tl-op-warn", move: "tl-op-warn", replace: "tl-op-warn",
  edit: "tl-op-warn", rename: "tl-op-warn", restore: "tl-op-warn",
  clear: "tl-op-bad", delete: "tl-op-bad", remove: "tl-op-bad", forget: "tl-op-bad",
  list: "tl-op-info", read: "tl-op-info", grep: "tl-op-info", search: "tl-op-info",
  recall: "tl-op-info", fetch: "tl-op-info", outline: "tl-op-info", check: "tl-op-info",
};
function toolDescriptorOp(row) {
  const name = row?.name || "";
  const args = _descParse(row?.request) ?? {};
  const res = _descParse(row?.response);
  let op = "";
  if (["task", "todo", "plan", "task_board", "checklist"].includes(name)) {
    op = String(args.op ?? res?.op ?? "list");
  } else if (typeof args.op === "string" && args.op) {
    op = args.op;
  } else {
    // Verb is the tool name's last segment: fs_write -> write.
    op = name.split("_").pop() ?? "";
  }
  const cls = _DESC_OP_CLASS[op.toLowerCase()];
  return cls ? { op, cls } : null;
}
/** Secondary detail for the expanded row: notes first (the task board's
 *  "how" field), then detail/description, then acceptance criteria.
 *  Null when the call carries none — the PARAMETERS panel already shows
 *  the full arguments, this panel surfaces the human-readable part. */
function toolDetailText(row) {
  const args = _descParse(row?.request) ?? {};
  const parts = [];
  for (const k of ["notes", "detail", "description"]) {
    if (typeof args[k] === "string" && args[k].trim()) parts.push(args[k].trim());
  }
  if (Array.isArray(args.acceptance) && args.acceptance.length) {
    parts.push("Acceptance:\n" + args.acceptance.map((a) => `- ${a}`).join("\n"));
  }
  if (Array.isArray(args.depends_on) && args.depends_on.length) {
    parts.push(`Depends on: ${args.depends_on.join(", ")}`);
  }
  return parts.length ? parts.join("\n\n") : null;
}
/** Descriptor as HTML: the leading op/verb wrapped in its semantic
 *  colour (add green, update amber, clear/delete red, list/read blue —
 *  toolDescriptorOp in ui/chat-render-tools.js), the rest plain. The
 *  chevron beside it is the expand affordance (rotates down when open);
 *  expanding shows the detail panel (notes) plus parameters/result. */
function tlLabelHtml(text, row, ctx) {
  const hidden = ctx?.cap === 0 || row?.hidden;
  const opInfo = !hidden && typeof toolDescriptorOp === "function" ? toolDescriptorOp(row) : null;
  if (opInfo && text.toLowerCase().startsWith(opInfo.op.toLowerCase())) {
    const head = text.slice(0, opInfo.op.length);
    return `<span class="tl-op ${opInfo.cls}">${esc(head)}</span>${esc(text.slice(opInfo.op.length))}`;
  }
  if (text.startsWith("Edit ")) return `<span class="tl-op tl-op-warn">Edit</span>${esc(text.slice(4))}`;
  return esc(text);
}
function tlCallLabelHtml(row, info, ctx) {
  return tlLabelHtml(tlCallLabel(row, info, ctx), row, ctx);
}
/** NOTES/detail panel for the expanded call (secondary fields: task
 *  notes, acceptance criteria, dependencies). Null when none, and
 *  hidden with the rest of the tool content at cap 0. */
function tlDetailPanelData(row, ctx) {
  if (ctx.cap === 0 || row.hidden) return null;
  const text = typeof toolDetailText === "function" ? toolDetailText(row) : null;
  if (!text) return null;
  const clip = clipToolText(text, Math.max(ctx.cap, TOOL_ARG_CHARS));
  return { title: `NOTES${clip.truncated ? " · truncated" : ""}`, text: clip.text, copyKey: `${row.key}:notes`, raw: text, cls: "tl-notes" };
}
// ---- end tool descriptors ----
