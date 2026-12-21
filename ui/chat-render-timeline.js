// ceiling; loaded right after it. The tasks/questions entry builders
// not for evaluation.
// ---- transcript timeline ----
// implementation detail and are never shown as numbers.
// (paintTimeline): keyed row nodes are created once, updated in place
// (textContent only) as frames arrive, and appended — the card is never
// innerHTML-rebuilt per chunk, so streaming never loses expanded state,
// focus, or scroll position, and completed rows are never rebuilt.
// Display and persistence are separate: this runs on every paint,
// never waiting on a save, a turn boundary, or stream end.
const TL_RUN_RE = /^Running tool round (\d+):/;
const TL_SEAM_RE = /^Tool round (\d+) finished; waiting for model/;

/** Machine-status labels are not information: routing, receiving, and
 *  checking lines describe the router's own plumbing, not what the agent
 *  thought or did. They are dropped at grouping time, so restored turns
 *  (which already persisted them) are fixed too. Unknown labels still
 *  render as plain prose — only the known garbage is dropped. */
const TL_STATUS_RE = /^(Connecting to router|Routing( to a model| tier \d+:.*| · \d+ attempts?)|Receiving (model )?(tool request|response|reasoning)|Checking whether verification is needed|Waiting for router updates|Continuing an incomplete response|Verification found issues; continuing \(round \d+\)|Run checkpointed after a gateway cutoff; resuming .*)$/;

/** Pure grouping of communications events + tool rows into transcript entries.
 * Entries, in chronological order:
 *  {type:'work', round, rows} — one block per tool round, at its
 *    chronological position: prose (thinking) before it, the round's
 *    calls under it, then the next round's prose/work follows.
 *  {type:'prose', text} — a surviving communication line (anything that is
 *    not machine status). Thought rows are gone: what the agent "thought"
 *    shows in its words and its work, not in routing status.
 *  {type:'tasks', messageIndex, tasks:[{id,title,status,seq,evidence?}]} —
 *    one entry per message holding that turn's task list.
 *  {type:'question', question:{id,text,options?,status,answer?,seq,answerSeq?}} —
 *    one entry per ask_user call. Tasks/questions sit immediately after
 *    the work block (see tlInsertTasksQuestions); `extra` (tlTasksExtra)
 *    carries the pre-built lists and the message index. */
function groupTimelineEntries(events, rows, live = false, extra = null) {
  const list = Array.isArray(events) ? events : [];
  const byRound = new Map();
  const nullRows = [];
  for (const r of rows ?? []) {
    if (r.round == null) nullRows.push(r);
    else {
      const arr = byRound.get(r.round) ?? [];
      arr.push(r);
      byRound.set(r.round, arr);
    }
  }
  const runRounds = list.map((e) => TL_RUN_RE.exec(e.label)?.[1]).filter((x) => x != null).map(Number);
  const lastRound = runRounds.length ? runRounds[runRounds.length - 1] : null;
  const entries = [];
  let thought = null;
  let sawCommands = false;
  const closeThought = () => {
    if (!thought) return;
    // Surviving lines become plain prose — no "Thought for N seconds"
    // wrapper, no duration. A thought with nothing left renders nothing.
    for (const line of thought.lines) entries.push({ type: "prose", text: line });
    thought = null;
  };
  for (const event of list) {
    const run = TL_RUN_RE.exec(event.label);
    if (run) {
      closeThought();
      const round = Number(run[1]);
      const entryRows = [...(byRound.get(round) ?? [])];
      if (round === lastRound) entryRows.push(...nullRows);
      entries.push({ type: "work", round, rows: entryRows });
      sawCommands = true;
      continue;
    }
    if (TL_SEAM_RE.test(event.label)) {
      // Seam: never rendered. It closes the round and opens the next thought.
      closeThought();
      thought = { startSeconds: event.seconds, lines: [] };
      continue;
    }
    if (TL_STATUS_RE.test(event.label)) continue;
    if (!thought) thought = { startSeconds: event.seconds, lines: [] };
    thought.lines.push(event.label);
  }
  if (thought) closeThought();
  if (!sawCommands && (rows ?? []).length) {
    entries.push({ type: "work", round: null, rows: [...rows] });
  }
  // Per-round work blocks stay at their chronological positions: thinking
  // (prose) → that round's calls → next thinking → next round's calls.
  // The `live` flag no longer changes the shape.
  void live;
  // Consecutive same-header items group under ONE main block: back-to-back
  // work rounds (every header reads "thinking") merge into a single
  // thinking block holding each round's thinking/prose and one tool-calls
  // group; back-to-back prose lines merge into one block. A different
  // header (tasks/question/mode, or prose between rounds) breaks the run.
  const merged = [];
  for (const e of entries) {
    const last = merged[merged.length - 1];
    if (e.type === "work" && last?.type === "work") {
      last.rounds.push({ round: e.round, rows: e.rows });
      last.rows.push(...e.rows);
    } else if (e.type === "prose" && last?.type === "prose") {
      last.lines.push(e.text);
      last.text = last.lines.join("\n");
    } else if (e.type === "work") {
      merged.push({ type: "work", round: e.round, rounds: [{ round: e.round, rows: e.rows }], rows: [...e.rows] });
    } else if (e.type === "prose") {
      merged.push({ type: "prose", text: e.text, lines: [e.text] });
    } else merged.push(e);
  }
  // Tasks/questions ride along after the work block. Guarded: a harness
  // that loads this slice without the entries slice groups exactly as
  // before, with no tasks/question entries invented.
  const withTQ = typeof tlInsertTasksQuestions === "function" && typeof tlTasksQuestions === "function"
    ? tlInsertTasksQuestions(merged, tlTasksQuestions(extra))
    : merged;
  withTQ.forEach((e, idx) => { e.index = idx; });
  return withTQ;
}

function tlEntryKey(entry) {
  if (entry.type === "mode") return "mode";
  if (entry.type === "work") return `work:${entry.round ?? "turn"}`;
  if (entry.type === "tasks") return `tasks:${entry.messageIndex ?? 0}`;
  if (entry.type === "question") return `question:${entry.question?.id ?? "?"}`;
  return `prose:${entry.index ?? 0}`;
}
/** A refused tool call: the server (Packet B) refuses an undeclared tool
 *  with TOOL_NOT_DECLARED. Until that check lands, a fake refusal with the
 *  same shape exercises the same row. */
function tlRefusalFor(row) {
  if (row.ok !== false) return null;
  const text = [row.error, typeof row.response === "string" ? row.response : ""].filter(Boolean).join(" ");
  const match = /TOOL_NOT_DECLARED(?::\s*([^\n]*))?/.exec(text);
  if (!match) return null;
  return { tool: row.name, reason: (match[1] || "not in this turn's declared tool set").trim() };
}
function tlModeLabels(m) {
  const k = m?._m ?? {};
  if (k.modeLabels?.length) return k.modeLabels.join(" → ");
  const ids = k.modes ?? [];
  if (!ids.length) return "this turn's modes";
  return ids.map((id) => (typeof TASK_MODES !== "undefined" && TASK_MODES[id] ? TASK_MODES[id].label : id)).join(" → ");
}
function tlIsOpen(m, key, fallback) {
  const open = m?._m?.tlOpen;
  return open && key in open ? Boolean(open[key]) : fallback;
}
function tlSetOpen(m, key, open) {
  const box = (m._m ??= {});
  (box.tlOpen ??= {})[key] = Boolean(open);
}
function tlCopyRawFor(registry, key) {
  return registry?.get(key) ?? null;
}
/** Durations in whole seconds, and only when they mean something (a second
 *  or more). Milliseconds are noise — nobody reads "424ms" as information. */
function tlSeconds(msTotal) {
  if (!Number.isFinite(msTotal) || msTotal < 1000) return "";
  return `${Math.round(msTotal / 1000)}s`;
}
function tlCallDur(row) {
  return tlSeconds(row.ms);
}
/** The work block's one-line summary: the tools it used, by name, with
 *  repeat counts — never the word "tool" on its own. When a restored turn
 *  genuinely lost the names, the count is the honest label. */
function tlWorkLabel(rows, ctx) {
  // One call in the round: the block label IS that call's descriptor —
  // "add task (fix the parser…)", not a bare "task".
  if ((rows ?? []).length === 1 && typeof toolDescriptor === "function") {
    const d = toolDescriptor(rows[0], { hidden: ctx?.cap === 0 || rows[0].hidden });
    return d.length > 90 ? d.slice(0, 87) + "…" : d;
  }
  const counts = new Map();
  let unknown = 0;
  for (const r of rows ?? []) {
    const n = r.name ?? "";
    if (!n) unknown++;
    else counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n));
  // Concurrent segments are named honestly: "parallel ×3" per batch.
  const batches = new Map();
  for (const r of rows ?? []) if (r.parallelBatch) batches.set(r.parallelBatch, r.parallelSize ?? (batches.get(r.parallelBatch) ?? 0) + 1);
  for (const size of batches.values()) if (size > 1) parts.push(`parallel ×${size}`);
  if (unknown) parts.push(`${unknown} call${unknown === 1 ? "" : "s"}`);
  if (!parts.length) return `${rows.length} call${rows.length === 1 ? "" : "s"}`;
  const joined = parts.join(" · ");
  return joined.length > 80 ? joined.slice(0, 77) + "…" : joined;
}
function tlCallMark(row) {
  if (row.running) return { cls: "", text: "…" };
  if (row.ok === false) return { cls: "tl-bad", text: "✗" };
  if (row.ok === true) return { cls: "tl-ok", text: "✓" };
  return { cls: "", text: "" };
}
function tlCallLabel(row, info, ctx) {
  if (info && info.kind !== "nochange" && info.diff) {
    const stats = tlDiffStats(info.diff);
    return `Edit ${info.path} +${stats.added} −${stats.removed} ×${stats.hunks}${info.truncated ? " (truncated)" : ""}`;
  }
  // Descriptive label from stored args/result (toolDescriptor in
  // ui/chat-render-tools.js): "add task (fix the parser…)",
  // "fs_list (src/) 12 folders, 34 files" — never "Used fs_list" and
  // never a bare tool name. Computed at render, so persisted rows
  // saved before descriptors existed improve on reload too.
  if (typeof toolDescriptor === "function") {
    const d = toolDescriptor(row, { hidden: ctx?.cap === 0 || row.hidden });
    return row.parallelBatch && row.parallelSize > 1 ? `${d} · parallel ×${row.parallelSize}` : d;
  }
  return row.name ? `${row.name} (details not loaded)` : "Tool call (name not saved)";
}
/** RESULT panel content by case, or null when there is no result to show
 *  (legacy saved call: the honest one-line note covers it, no fake box).
 *  Never "No output" for a failure; truncation is labelled with the true
 *  length when known. Errors get their own panel (tlErrorPanelData). */
function tlStdoutFor(row, cap) {
  if (row.pending) return { text: "Waiting for result…", truncated: false, fullLength: 0 };
  if (row.running) return { text: "Waiting for tool response…", truncated: false, fullLength: 0 };
  if (row.hidden || cap === 0) return { text: "Result hidden by output settings.", truncated: false, fullLength: 0 };
  const source = typeof row.stdout === "string" && row.stdout ? row.stdout : row.response;
  if (typeof source !== "string") return { text: "", truncated: false, fullLength: 0 };
  if (source === "") return { text: "", truncated: false, fullLength: 0 };
  const pretty = prettyToolText(source);
  const clip = clipToolText(pretty, cap);
  return { text: clip.text || "", truncated: clip.truncated || row.resultTruncated, fullLength: pretty.length };
}
function tlCommandPanelData(row, ctx, streaming) {
  if (ctx.cap === 0) return { title: "parameters", text: "Parameters hidden by output settings.", copyKey: null, raw: null, partial: false };
  if (row.request == null) return null;
  const raw = typeof row.request === "string" ? row.request : prettyToolText(row.request);
  // A file being written displays as itself — a code block named by its
  // path, growing as the arguments stream in — not as escaped JSON.
  const file = typeof extractStreamingFile === "function" ? extractStreamingFile(row.request) : null;
  if (file) {
    // File bodies are never clipped: the panel is the file, whole.
    const title = `parameters${file.path ? ` · ${file.path}` : ""}${streaming ? " · streaming" : ""}`;
    const rest = file.rest ? `<pre>${esc(prettyToolText(file.rest))}</pre>` : "";
    return { title, text: file.content || "", html: rest + codeBlockHtml(file.content || "", file.lang, file.path || file.lang), copyKey: raw ? `${row.key}:command` : null, raw, partial: streaming };
  }
  const pretty = prettyToolText(row.request);
  const clip = clipToolText(pretty, TOOL_ARG_CHARS);
  const title = `parameters${streaming ? " · streaming" : ""}${clip.truncated ? " · truncated" : ""}`;
  return { title, text: clip.text || "", copyKey: raw ? `${row.key}:command` : null, raw, partial: streaming };
}
function tlStdoutPanelData(row, ctx) {
  // A file read displays the file whole, as a code block — never clipped.
  if (ctx.cap !== 0 && !row.hidden && typeof row.response === "string") {
    try {
      const parsed = JSON.parse(row.response);
      if (parsed && typeof parsed.content === "string" && typeof parsed.path === "string" && !parsed.binary) {
        const lang = typeof langForPath === "function" ? langForPath(parsed.path) : "";
        return { title: `stdout · ${parsed.path}`, text: parsed.content, html: codeBlockHtml(parsed.content, lang, parsed.path), copyKey: `${row.key}:stdout`, raw: row.response };
      }
    } catch { /* not a file result */ }
  }
  const out = tlStdoutFor(row, ctx.cap);
  if (!out || (!out.text && !row.pending && !row.running)) return null;
  let title = "result";
  const digest = (() => {
    try { return tlResultDigest(JSON.parse(row.response ?? "")); } catch { return ""; }
  })();
  if (digest) title += ` · ${digest}`;
  if (out.truncated) title += " · truncated";
  if (out.truncated && !row.resultTruncated && out.fullLength > out.text.length) title += ` (${out.fullLength} chars)`;
  const rawSource = typeof row.stdout === "string" && row.stdout ? row.stdout : row.response;
  const raw = typeof rawSource === "string" && !row.hidden && ctx.cap !== 0 ? rawSource : null;
  return { title, text: out.text, copyKey: raw ? `${row.key}:stdout` : null, raw };
}
function tlThinkingPanelData(row, ctx) {
  if (!row.thinking || ctx.cap === 0) return null;
  const clip = clipToolText(row.thinking, Math.max(ctx.cap, TOOL_ARG_CHARS));
  return { title: `thinking${row.thinkingTruncated || clip.truncated ? " · truncated" : ""}`, text: clip.text, copyKey: `${row.key}:thinking`, raw: row.thinking, cls: "tl-thinking" };
}
function tlErrorPanelData(row) {
  const text = [row.stderr, row.error].filter((v) => typeof v === "string" && v).join("\n");
  // No text, no section: empty stderr boxes were pure noise (user Dec 21).
  if (!text) return null;
  return { title: "stderr", text, copyKey: null, raw: null, cls: "tl-error" };
}
/** One-line result digest for the panel title: what landed, not how many
 *  bytes of JSON say so. "" when nothing reads as a digest. */
function tlResultDigest(parsed) {
  if (!parsed || typeof parsed !== "object") return "";
  for (const key of ["added", "updated"]) {
    const v = parsed[key];
    if (v && typeof v === "object" && !Array.isArray(v) && typeof v.title === "string" && v.title.trim()) {
      const title = v.title.trim().replace(/\s+/g, " ");
      return `${key === "added" ? "+" : "~"} ${title.length > 42 ? title.slice(0, 42) + "…" : title}`;
    }
  }
  if (typeof _descResultSummary === "function") {
    const s = _descResultSummary(parsed, "");
    if (s) return s;
  }
  return "";
}
function tlWarnPanelData(row) {
  if (!row.warn && !row.warnings && !row.stdwarn) return null;
  const text = String(row.stdwarn ?? row.warnings ?? row.warn);
  return { title: "stdwarn", text, copyKey: null, raw: null, cls: "tl-warn" };
}
/** Exact duration + status line for the expanded call (row shows seconds). */
function tlCallMetaText(row) {
  const parts = [];
  if (Number.isFinite(row.ms)) parts.push(`${Math.round(row.ms)} ms`);
  if (row.status && row.status !== "completed") parts.push(row.status);
  if (row.code) parts.push(row.code);
  return parts.join(" · ");
}
/** Group header label: a block wrapping exactly one call carries that
 *  call's own descriptor — never a bare "tool calls" (user Dec 21). */
function tlGroupLabelHtml(rows, ctx) {
  if (rows && rows.length === 1) {
    const row = rows[0];
    const info = typeof tlEditInfoForRow === "function" ? tlEditInfoForRow(row) : null;
    return typeof tlCallLabelHtml === "function" ? tlCallLabelHtml(row, info, ctx) : esc(tlCallLabel(row, info, ctx));
  }
  return "tool calls";
}
function tlPanelHtml(kind, data, open = false) {
  // thinking / parameters / stdout / stderr / stdwarn start expanded
  // (user spec); other evidence panels start collapsed. Bar toggles.
  const preCls = [data.partial ? "tl-partial" : "", kind === "thinking" ? "tl-thinking-pre" : ""].filter(Boolean).join(" ");
  // Code inside thinking/stdout/parameters renders as code blocks,
  // including a fence still streaming in (unclosed). Plain text keeps
  // the plain <pre> exactly as before.
  const rich = data.html ?? (kind === "thinking" && typeof thinkingHtml === "function"
    ? thinkingHtml(data.text)
    : typeof hasCodeFence === "function" && hasCodeFence(data.text) ? codeRichHtml(data.text) : null);
  const edge = ""; // one control per panel: the label bar above toggles it
  const pre = rich != null
    ? `<div class="tl-rich${preCls ? ` ${preCls}` : ""}" data-clamp="${open ? "off" : "on"}">${rich}</div>${edge}`
    : `<pre${preCls ? ` class="${preCls}"` : ""} data-clamp="${open ? "off" : "on"}">${esc(data.text)}</pre>${edge}`;
  // Compact: the outer "thinking" row is the header — no nested
  // THINKING/Copy bar inside it. Other panels keep one slim label row.
  if (kind === "thinking") return `<div class="tl-panel${data.cls ? ` ${data.cls}` : ""}" data-tl-panel="${kind}">${pre}</div>`;
  return `<div class="tl-panel${data.cls ? ` ${data.cls}` : ""}" data-tl-panel="${kind}"><div class="tl-panel-bar"><div role="button" tabindex="0" class="tl-panel-btn" aria-expanded="${open}"><span class="tl-chev" aria-hidden="true">▸</span><span class="tl-panel-title">${esc(data.title)}</span></div></div>${pre}</div>`;
}
function tlPanelHtmlFor(kind, data, ctx, open = false) {
  if (!data) return "";
  if (data.copyKey && data.raw != null) ctx.registry?.set(data.copyKey, data.raw);
  return tlPanelHtml(kind, data, open);
}
function tlCommandPanelHtml(row, ctx, streaming, open = false) {
  return tlPanelHtmlFor("command", tlCommandPanelData(row, ctx, streaming), ctx, open);
}
function tlStdoutPanelHtml(row, ctx, open = false) {
  return tlPanelHtmlFor("stdout", tlStdoutPanelData(row, ctx), ctx, open);
}
function tlDiffPanelHtml(row, info, ctx) {
  const stats = tlDiffStats(info.diff);
  ctx.registry?.set(`${row.key}:diff`, info.diff);
  const bar = `<div class="tl-diff-bar"><span>${esc(info.path)}</span><span>+${stats.added} −${stats.removed}</span><button type="button" class="tl-panel-copy" data-tl-copy="${esc(row.key)}:diff">Copy patch</button></div>`;
  const note = info.note ? `<div class="tl-thought-line">${esc(info.note)}</div>` : "";
  return `<div class="tl-diff">${bar}${note}${tlDiffHtml(info.diff, { gutter: info.gutter, truncated: info.truncated, key: row.key })}</div>`;
}
function tlCallHtml(row, m, ctx, info, isFirst = false) {
  info ??= tlEditInfoForRow(row);
  const key = `call:${row.key}`;
  // Live calls show their body as it streams; every finished call settles
  // into its one header line (user Dec 21 — the screen was a wall of open
  // panels). A reader's toggle is recorded and always wins.
  const open = tlIsOpen(m, key, row.pending === true || row.running === true);
  const mark = tlCallMark(row);
  const streaming = ctx.live && (row.running || row.pending);
  const refusal = tlRefusalFor(row);
  const blocked = refusal ? `<div class="tl-thought-line" data-tl-blocked>Blocked by ${esc(tlModeLabels(m))}: ${esc(refusal.reason)}</div>` : "";
  const parts = [];
  if (info && info.kind === "nochange") {
    parts.push(`<div class="tl-panel" data-tl-panel="diff"><div class="tl-panel-bar"><span class="tl-panel-title">DIFF</span></div><div>No change</div></div>`);
  } else if (info && info.diff) {
    parts.push(tlDiffPanelHtml(row, info, ctx));
  }
  const meta = tlCallMetaText(row);
  if (meta) parts.push(`<div class="tl-thought-line" data-tl-meta>${esc(meta)}</div>`);
  // Panel folds remember what the reader opened (panel:<kind>:<row key>)
  // so repaints and later sections never close them again.
  const pOpen = (kind, def) => tlIsOpen(m, `panel:${kind}:${row.key}`, def);
  if (typeof tlDetailPanelData === "function") parts.push(tlPanelHtmlFor("detail", tlDetailPanelData(row, ctx), ctx, pOpen("detail", false)));
  parts.push(tlCommandPanelHtml(row, ctx, streaming, pOpen("command", false)));
  parts.push(tlStdoutPanelHtml(row, ctx, pOpen("stdout", false)));
  // The failure's reason only lives in its error panel — that one opens
  // with the failed call; every other section starts as a small window.
  parts.push(tlPanelHtmlFor("error", tlErrorPanelData(row), ctx, pOpen("error", row.ok === false || Boolean(row.error))));
  parts.push(tlPanelHtmlFor("stdwarn", tlWarnPanelData(row), ctx, pOpen("stdwarn", false)));
  const missing = typeof toolMissingNote === "function" ? toolMissingNote(row) : "";
  if (missing) parts.push(`<div class="tl-thought-line" data-tl-missing>${esc(missing)}</div>`);
  return `<div class="tl-call${streaming ? " tl-running" : ""}"><div role="button" tabindex="0" class="tl-call-btn kono-collapse-btn${streaming ? " tl-running" : ""}" data-tl-key="${esc(key)}" data-state="${open ? "open" : "closed"}" aria-expanded="${open}"><span class="tl-chev kono-collapse-chev" aria-hidden="true">▸</span><span class="tl-lbl">${typeof tlCallLabelHtml === "function" ? tlCallLabelHtml(row, info, ctx) : esc(tlCallLabel(row, info, ctx))}</span><span${mark.cls ? ` class="${mark.cls}"` : ""}>${esc(mark.text)}</span><span class="tl-call-dur">${esc(tlCallDur(row))}</span></div>${blocked}<div class="tl-body kono-collapse-body" data-clamp="${open ? "off" : "on"}">${parts.join("")}</div></div>`;
}
/** Minimal tasks/question rows, used only when the feature slices are
 *  absent: the timeline never breaks, and the data still shows. The
 *  shipped renderers (taskEntryHtml / questionEntryHtml) own the real
 *  cards; question options render as plain text here — read-only, like
 *  the cards themselves (no wait-for-human mechanism exists yet). */
function tlTasksFallbackLabel(entry) {
  const done = entry.tasks.filter((t) => t.status === "done").length;
  return `Tasks · ${done}/${entry.tasks.length} done`;
}
function tlTasksFallbackHtml(entry, m, ctx, isLast) {
  const key = tlEntryKey(entry);
  const open = tlIsOpen(m, key, ctx.live && isLast);
  const lines = entry.tasks.map((t) => `<div class="tl-thought-line" data-tl-task="${esc(t.id)}">${esc(t.title)} — ${esc(t.status)}</div>`).join("");
  return `<div class="tl-entry"><div role="button" tabindex="0" class="tl-row-btn kono-collapse-btn" data-tl-key="${esc(key)}" data-state="${open ? "open" : "closed"}" aria-expanded="${open}"><span class="tl-chev kono-collapse-chev" aria-hidden="true">▸</span><span class="tl-lbl">${esc(tlTasksFallbackLabel(entry))}</span></div><div class="tl-body kono-collapse-body" data-clamp="${open ? "off" : "on"}">${lines}</div><div class="sec-edge" role="button" tabindex="0" aria-label="Expand section" title="Expand"></div></div>`;
}
function tlQuestionFallbackLabel(entry) {
  const q = entry.question;
  const text = q.text.length > 80 ? q.text.slice(0, 77) + "…" : q.text;
  return `Question: ${text || "(no question text)"}`;
}
function tlQuestionFallbackHtml(entry, m, ctx, isLast) {
  const key = tlEntryKey(entry);
  const open = tlIsOpen(m, key, ctx.live && isLast);
  const q = entry.question;
  const lines = [`<div class="tl-thought-line">${esc(q.text)}</div>`];
  if (q.options?.length) lines.push(`<div class="tl-thought-line">${esc(q.options.join(" · "))}</div>`);
  if (q.answer != null) lines.push(`<div class="tl-thought-line">Answer: ${esc(String(q.answer))}</div>`);
  return `<div class="tl-entry"><div role="button" tabindex="0" class="tl-row-btn kono-collapse-btn" data-tl-key="${esc(key)}" data-state="${open ? "open" : "closed"}" aria-expanded="${open}"><span class="tl-chev kono-collapse-chev" aria-hidden="true">▸</span><span class="tl-lbl">${esc(tlQuestionFallbackLabel(entry))}</span></div><div class="tl-body kono-collapse-body" data-clamp="${open ? "off" : "on"}">${lines.join("")}</div><div class="sec-edge" role="button" tabindex="0" aria-label="Expand section" title="Expand"></div></div>`;
}
function tlEntryHtml(entry, m, ctx, isLast) {
  if (entry.type === "mode") {
    return `<div class="tl-entry tl-mode" data-tl-key="mode"><div class="tl-mode-line"><span class="tl-chev" aria-hidden="true">▸</span><span>${esc(entry.text)}</span></div></div>`;
  }
  if (entry.type === "prose") {
    return `<div class="tl-entry" data-tl-key="prose:${entry.index ?? 0}"><div class="tl-thought-line">${esc(entry.text)}</div></div>`;
  }
  if (entry.type === "tasks") {
    if (typeof taskEntryHtml === "function") return taskEntryHtml(entry.tasks, m, entry.resumeState ? { ...ctx, resumeState: entry.resumeState } : ctx);
    return tlTasksFallbackHtml(entry, m, ctx, isLast);
  }
  if (entry.type === "question") {
    if (typeof questionEntryHtml === "function") return questionEntryHtml(entry.question, m, ctx);
    return tlQuestionFallbackHtml(entry, m, ctx, isLast);
  }
  // Work = one thinking block per round: thinking text first (shown,
  // 6-line auto-scrolling view), then the round's tool calls under it.
  // Only the latest block starts expanded: when new thinking arrives the
  // previous block (thinking + its tool calls) collapses via isLast,
  // unless the reader toggled it themselves (tlOpen / _tlUser).
  const key = tlEntryKey(entry);
  const open = tlIsOpen(m, key, ctx.live && isLast);
  const rows = entry.rows ?? [];
  const running = ctx.live && rows.some((r) => r.running || r.pending);
  const totalMs = rows.reduce((s, r) => s + (Number.isFinite(r.ms) && r.ms > 0 ? r.ms : 0), 0);
  const dur = tlSeconds(totalMs);
  // One head per grouped round, in order, under the single header.
  let head = "";
  for (const round of entry.rounds ?? [{ round: entry.round, rows }]) {
    const first = round.rows?.[0];
    let roundHead = "";
    const interimDup = first?.interim && first?.thinking &&
      (first.thinking.includes(first.interim.slice(0, 120)) || first.interim.includes(first.thinking.slice(0, 120)));
    if (first?.interim && ctx.cap !== 0 && !interimDup) {
      const clip = clipToolText(first.interim, Math.max(ctx.cap, TOOL_ARG_CHARS));
      roundHead += `<div class="tl-thought-line" data-tl-prose>${typeof thinkingHtml === "function" ? thinkingHtml(clip.text) : esc(clip.text)}${clip.truncated || first.interimTruncated ? " · truncated" : ""}</div>`;
    }
    if (roundHead) head += `<div class="tl-round-head" data-round="${esc(String(round.round ?? "turn"))}">${roundHead}</div>`;
  }
  const prose = "";
  const groupKey = `toolcalls:${entry.round ?? "turn"}`;
  const groupOpen = tlIsOpen(m, groupKey, true);
  const group = rows.length
    ? `<div class="tl-toolcalls"><div role="button" tabindex="0" class="tl-row-btn tl-toolcalls-btn kono-collapse-btn" data-tl-key="${esc(groupKey)}" data-state="${groupOpen ? "open" : "closed"}" aria-expanded="${groupOpen}"><span class="tl-chev kono-collapse-chev" aria-hidden="true">▸</span><span class="tl-lbl">${tlGroupLabelHtml(rows, ctx)}</span><span class="tl-dur">${rows.length}</span></div><div class="tl-body tl-toolcalls-body kono-collapse-body" data-clamp="${groupOpen ? "off" : "on"}">${rows.map((r, idx) => tlCallHtml(r, m, ctx, undefined, idx === 0)).join("")}</div><div class="sec-edge" role="button" tabindex="0" aria-label="Expand section" title="Expand"></div></div>`
    : "";
  return `<div class="tl-entry tl-work-block" data-tl-key="${esc(key)}"><div class="tl-body" data-clamp="off">${head}${prose}${group}</div></div>`;
}
/** Full card as an HTML string, for tests only: live rendering never calls
 *  this — paintTimeline builds keyed nodes via tlEntryHtml and reconciles
 *  them in place per chunk instead of re-rendering the whole string. */
function timelineHtml(m, i, prefs, registry, nowSeconds) {
  const p = prefs ?? (typeof preferences !== "undefined" ? preferences : {});
  const k = m._m ?? {};
  const events = k.communications ?? [];
  const rows = toolRowsFor(m, i);
  const live = Boolean(k.live);
  const extra = typeof tlTasksExtra === "function" ? tlTasksExtra(m, i) : null;
  const grouped = groupTimelineEntries(events, rows, live, extra);
  // Tasks/questions are chat content, not log noise: they stay visible
  // even when the communication timeline is turned off.
  const entries = p.communicationLog ? grouped : grouped.filter((e) => e.type === "tasks" || e.type === "question");
  // The Mode row is prepended AFTER the pure grouping (which existing
  // tests depend on): selected modes in order + the derived summary.
  if (k.modes?.length && k.modeSummary) entries.unshift({ type: "mode", text: k.modeSummary, index: -1 });
  if (!entries.length) return "";
  // A tasks/questions-only turn (no communications) still renders the
  // card; a turn with neither communications nor tasks/questions — or
  // only machine-status lines, which grouping drops — renders nothing.
  if (!events.length && !entries.some((e) => e.type === "tasks" || e.type === "question")) return "";
  const ctx = {
    cap: Number.isFinite(p.toolOutputChars) ? p.toolOutputChars : TOOL_ARG_CHARS,
    registry: registry ?? null,
    nowSeconds: nowSeconds ?? (events.length ? events[events.length - 1].seconds : 0),
    live,
    messageIndex: i,
  };
  const lastIdx = entries.length - 1;
  return `<div class="tl-card"><div class="tl-stack">${entries.map((e, idx) => tlEntryHtml(e, m, ctx, idx === lastIdx)).join("")}</div></div>`;
}

