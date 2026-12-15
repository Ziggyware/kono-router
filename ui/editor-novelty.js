// Editor "Novelty" button: increase the novelty of the open file's
// content. The button saves a dirty buffer first (so the agent reads what
// is on screen), then sends one chat request naming the file — or the
// selected line range — with behavior-preservation and verification
// constraints. If a reply is already streaming, sendChat queues it and
// the queued request is made a task while it waits. Any composer draft
// is preserved across the send.
function noveltyPrompt(path, selRange) {
  const scope = selRange
    ? `the selected content (lines ${selRange[0]}-${selRange[1]}) of \`${path}\``
    : `the content of \`${path}\``;
  return [
    `Increase the novelty of ${scope}.`,
    ``,
    `Read the file first, then rewrite it to be genuinely more novel and original — avant-garde, ultra-modern, virtuoso quality — not merely renamed or reformatted. Prefer stronger ideas: better abstractions, data structures, algorithms, interaction/visual design, and capabilities the current version lacks, where they fit the file's purpose.`,
    ``,
    `Constraints:`,
    `- Preserve behavior, public API, and existing tests unless a change is a clear improvement you can verify.`,
    `- No gratuitous renaming, churn, or novelty for its own sake; every change must earn its place.`,
    `- Production-grade: valid, correct, maintainable code in the right files (CSS in .css, JS in .js, TS in .ts); no smart quotes in code.`,
    `- Edit with fs_patch/fs_write, then verify: typecheck/tests for code, and for rendered output confirm it is not blank black/white before claiming success.`,
    `- Report what became more novel and why, plus the verification evidence.`,
  ].join("\n");
}

async function increaseFileNovelty() {
  const btn = $("#wsp-novelty");
  const path = typeof wsp !== "undefined" ? wsp.editing : null;
  if (!path) { toast("open a file first — Novelty rewrites the open file", true); return; }
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  try {
    if (wsp.dirty && typeof wspSaveFile === "function") {
      await wspSaveFile();
      if (wsp.dirty) { toast("save the file first — Novelty needs the current content on disk", true); return; }
    }
    const ed = $("#wi-ed");
    let selRange = null;
    if (ed && ed.selectionStart !== ed.selectionEnd) {
      const before = ed.value.slice(0, ed.selectionStart);
      const startLine = before.split("\n").length;
      const endLine = ed.value.slice(0, ed.selectionEnd).split("\n").length;
      selRange = [startLine, endLine];
    }
    const inp = $("#cinput");
    const draft = inp?.value ?? "";
    if (inp) inp.value = noveltyPrompt(path, selRange);
    try {
      await sendChat();
    } finally {
      // sendChat clears the composer; give the user's draft back.
      if (inp && draft && !inp.value) {
        inp.value = draft;
        if (typeof autosize === "function") autosize(inp);
      }
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

$("#wsp-novelty")?.addEventListener("click", () => {
  increaseFileNovelty().catch((e) => toast(String(e?.message ?? e), true));
});
