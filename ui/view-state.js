// View-state preservation across view updates.
//
// Views in this app re-render by replacing DOM (innerHTML /
// replaceChildren). That silently resets two pieces of live user state:
//   - slider (input[type=range]) values the user just set, when the
//     re-render renders from stale state or defaults;
//   - the text cursor (focus + selection + scroll) in inputs,
//     textareas and contenteditable regions, when the focused node is
//     replaced (or merely moved, e.g. wrapped by custom-control.js).
//
// This module tracks user-set slider values and the focused cursor,
// watches for replacement nodes with the same identity, and restores
// them. It loads before every other UI slice so no update can race it.
//
// Intentional programmatic changes (a sort preset, reset-to-defaults,
// settings import) must not be fought: call
//   konoViewState.accept(el)        // tracked state := el's current state
//   konoViewState.acceptAll(root)   // ... for every control under root
//   konoViewState.forgetSliders(root) // drop tracked sliders under root
// before/after applying them. A slider the user never touched is never
// tracked, so state-driven renders of untouched sliders always stand.
(function () {
  if (globalThis.konoViewState) return;

  const TEXT_TYPES = new Set([
    "text", "search", "url", "tel", "email", "password", "number", "",
  ]);

  // ---- identity -------------------------------------------------------
  // Stable across a re-render of the same view, distinct across views.
  // Explicit data-view-state-key wins; then id (the editor's aria-label
  // carries the file path, so a file switch is a different identity and
  // never inherits the previous file's caret); then identifying data
  // attributes / name / aria-label scoped to the nearest id ancestor;
  // finally structural position among same-kind controls in that scope.
  function scopeOf(el) {
    let n = el.parentElement;
    while (n && !n.id) n = n.parentElement;
    return n ? "#" + n.id : "";
  }
  function identity(el) {
    if (!el || el.nodeType !== 1) return null;
    const explicit = el.getAttribute?.("data-view-state-key");
    if (explicit) return "key:" + explicit;
    const kind = el.tagName === "TEXTAREA" ? "textarea"
      : el.isContentEditable ? "editable"
      : "input:" + (el.type || "text").toLowerCase();
    if (el.id) {
      const label = el.id === "wi-ed" ? "|" + (el.getAttribute("aria-label") || "") : "";
      return `id:${el.id}${label}`;
    }
    const scope = scopeOf(el);
    for (const attr of ["data-cmodel-weight", "data-key", "data-setting", "data-id", "data-q-call", "data-patch-call", "data-boost", "data-weight", "name"]) {
      const v = el.getAttribute?.(attr);
      if (v) return `${scope}|${kind}|${attr}=${v}`;
    }
    const aria = el.getAttribute?.("aria-label");
    if (aria) return `${scope}|${kind}|aria=${aria}`;
    const root = el.closest?.("[id]") || document.body;
    const peers = [...root.querySelectorAll("input,textarea,[contenteditable]")]
      .filter((p) => (p.tagName === "TEXTAREA" ? "textarea"
        : p.isContentEditable ? "editable"
        : "input:" + (p.type || "text").toLowerCase()) === kind);
    const idx = peers.indexOf(el);
    return idx >= 0 ? `${scope}|${kind}|#${idx}` : null;
  }

  const isSlider = (el) =>
    el?.tagName === "INPUT" && (el.type || "").toLowerCase() === "range";
  const isCursorField = (el) =>
    el?.tagName === "TEXTAREA" || el?.isContentEditable === true ||
    (el?.tagName === "INPUT" && TEXT_TYPES.has((el.type || "text").toLowerCase()));

  // ---- tracked state --------------------------------------------------
  const sliders = new Map(); // identity -> { value, at }
  const cursors = new Map(); // identity -> { start, end, dir, scrollTop, scrollLeft, value }
  let focusedKey = null;     // identity of the field that last held focus
  let focusedEl = null;      // ... and the node itself (to spot moves)
  let restoring = 0;         // >0 while we refocus/reselect: the focusin
                             // fired mid-restore (caret still at 0) must
                             // not overwrite the tracked cursor

  function captureSlider(el) {
    if (restoring) return;
    const key = identity(el);
    if (key) sliders.set(key, { value: String(el.value), at: Date.now() });
  }
  function captureCursor(el, dirty = false) {
    if (restoring || !isCursorField(el)) return;
    const key = identity(el);
    if (!key) return;
    focusedKey = key;
    focusedEl = el;
    if (el.isContentEditable) {
      const sel = document.getSelection?.();
      if (sel && sel.rangeCount && el.contains(sel.anchorNode)) {
        cursors.set(key, {
          start: charOffset(el, sel.anchorNode, sel.anchorOffset),
          end: charOffset(el, sel.focusNode, sel.focusOffset),
          dir: "none", scrollTop: el.scrollTop, scrollLeft: el.scrollLeft,
          value: el.textContent, dirty: dirty || cursors.get(key)?.dirty || false,
        });
      }
      return;
    }
    try {
      cursors.set(key, {
        start: el.selectionStart, end: el.selectionEnd,
        dir: el.selectionDirection || "none",
        scrollTop: el.scrollTop, scrollLeft: el.scrollLeft, value: el.value,
        dirty: dirty || cursors.get(key)?.dirty || false,
      });
    } catch { /* number/email inputs may not expose selection in some engines */ }
  }
  function charOffset(root, node, offset) {
    let n = 0;
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = walk.nextNode())) {
      if (t === node) return n + offset;
      n += t.textContent.length;
    }
    return n;
  }
  function placeCharOffset(root, start, end) {
    const locate = (want) => {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n = 0, t, last = null;
      while ((t = walk.nextNode())) {
        last = t;
        if (want <= n + t.textContent.length) return [t, want - n];
        n += t.textContent.length;
      }
      return last ? [last, last.textContent.length] : [root, 0];
    };
    const sel = document.getSelection?.();
    if (!sel) return;
    const [sn, so] = locate(start), [en, eo] = locate(end);
    try { sel.setBaseAndExtent(sn, so, en, eo); } catch { /* detached */ }
  }

  // ---- restore --------------------------------------------------------
  function syncSliderReadout(el) {
    const wrap = el.closest?.(".kctl");
    const val = wrap?.querySelector?.(".kctl-val");
    if (val) val.textContent = String(el.value);
    const b = el.closest?.("label")?.querySelector?.("b,output");
    if (b) b.textContent = String(el.value);
    if (el.id === "ptemp") {
      const out = document.getElementById("ptempv");
      if (out) out.textContent = String(el.value);
    }
    wrap?._kctlSync?.();
  }
  function restoreSlider(el) {
    restoring++;
    try { restoreSliderInner(el); } finally { restoring--; }
  }
  function restoreSliderInner(el) {
    const key = identity(el);
    const saved = key && sliders.get(key);
    if (saved && String(el.value) !== saved.value) {
      el.value = saved.value;
      syncSliderReadout(el);
      // Re-assert through the app's own handler so its state (not just
      // the DOM) holds the user's value. The handler's re-render now
      // renders the same value, so this terminates instead of looping.
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    // Focus: reclaim only when this slider held it and the update lost
    // it (body/null) — never steal focus moved elsewhere deliberately.
    const active = document.activeElement;
    if (key && key === focusedKey && (focusedEl === el || !focusedEl?.isConnected) &&
        (!active || active === document.body)) {
      el.focus({ preventScroll: true });
      focusedEl = el;
    }
  }
  function restoreCursor(el) {
    restoring++;
    try { restoreCursorInner(el); } finally { restoring--; }
  }
  function restoreCursorInner(el) {
    const key = identity(el);
    const saved = key && cursors.get(key);
    if (!saved) return;
    const wasFocused = key === focusedKey &&
      (focusedEl === el || !focusedEl?.isConnected);
    const active = document.activeElement;
    // Never steal focus the user (or the app, deliberately) moved
    // elsewhere; only reclaim it when it was lost to the update
    // (body/null) or the app already refocused this replacement.
    const mayFocus = wasFocused && (!active || active === document.body || active === el);
    // User-typed text that the re-render reset (pending tool result,
    // question answer, args box) comes back too, not just the caret.
    // Editor/composer are state-backed (buffer/draft): a replacement
    // carrying different text is an intentional reload, never override.
    if (saved.dirty && saved.value != null && el.id !== "wi-ed" && el.id !== "cinput") {
      if (el.isContentEditable) { if (el.textContent !== saved.value) el.textContent = saved.value; }
      else if (el.value !== saved.value) el.value = saved.value;
    }
    if (el.isContentEditable) {
      if (mayFocus) el.focus({ preventScroll: true });
      if (mayFocus) placeCharOffset(el, saved.start, saved.end);
    } else {
      const len = String(el.value ?? "").length;
      const start = Math.min(saved.start ?? len, len);
      const end = Math.min(saved.end ?? start, len);
      if (mayFocus && active !== el) el.focus({ preventScroll: true });
      try { el.setSelectionRange(start, end, saved.dir); } catch { /* unsupported type */ }
    }
    if (mayFocus || active === el) {
      if (saved.scrollTop != null) el.scrollTop = saved.scrollTop;
      if (saved.scrollLeft != null) el.scrollLeft = saved.scrollLeft;
    }
    if (mayFocus) { focusedEl = el; }
  }
  function restoreIn(node) {
    if (node.nodeType !== 1) return;
    const fields = [];
    if (isSlider(node) || isCursorField(node)) fields.push(node);
    node.querySelectorAll?.("input,textarea,[contenteditable]")
      .forEach((el) => fields.push(el));
    for (const el of fields) {
      if (isSlider(el)) restoreSlider(el);
      else if (isCursorField(el)) restoreCursor(el);
    }
  }

  // ---- tracking listeners (capture: run before app handlers) ----------
  document.addEventListener("input", (e) => {
    if (isSlider(e.target)) captureSlider(e.target);
    else captureCursor(e.target, true);
  }, true);
  document.addEventListener("change", (e) => {
    if (isSlider(e.target)) captureSlider(e.target);
  }, true);
  document.addEventListener("focusin", (e) => {
    if (isCursorField(e.target)) captureCursor(e.target);
    else if (isSlider(e.target)) { focusedKey = identity(e.target); focusedEl = e.target; }
  }, true);
  for (const type of ["keyup", "click", "select"]) {
    document.addEventListener(type, (e) => {
      if (document.activeElement === e.target) captureCursor(e.target);
    }, true);
  }
  document.addEventListener("selectionchange", () => {
    const a = document.activeElement;
    if (a && isCursorField(a)) captureCursor(a);
  });

  // ---- replacement watcher --------------------------------------------
  // Child-list only: attribute/character churn (streaming chat) must not
  // pay for this. Added subtrees are scanned for controls; a control
  // whose identity has tracked state gets it restored. This also covers
  // a focused node being moved (wrap/append), which drops focus.
  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) restoreIn(n);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ---- public API -----------------------------------------------------
  function controlsIn(root) {
    const out = [];
    if (!root) return out;
    if (isSlider(root) || isCursorField(root)) out.push(root);
    root.querySelectorAll?.("input,textarea,[contenteditable]")
      .forEach((el) => out.push(el));
    return out;
  }
  globalThis.konoViewState = {
    identity,
    // Intentional change: tracked state follows the DOM, no fighting.
    accept(el) {
      if (isSlider(el)) captureSlider(el);
      else if (isCursorField(el)) {
        const key = identity(el);
        if (key) cursors.delete(key);
      }
    },
    acceptAll(root) { for (const el of controlsIn(root)) this.accept(el); },
    forgetSliders(root) {
      for (const el of controlsIn(root)) {
        if (!isSlider(el)) continue;
        const key = identity(el);
        if (key) sliders.delete(key);
      }
    },
    // Explicit snapshot/restore around a known re-render.
    snapshot(root) {
      const snap = { sliders: new Map(), cursors: new Map(), focusedKey };
      for (const el of controlsIn(root)) {
        const key = identity(el);
        if (!key) continue;
        if (isSlider(el)) snap.sliders.set(key, String(el.value));
        else if (isCursorField(el)) {
          if (document.activeElement === el) captureCursor(el);
          if (cursors.has(key)) snap.cursors.set(key, cursors.get(key));
        }
      }
      return snap;
    },
    restore(root, snap) {
      if (!snap) return;
      for (const [k, v] of snap.sliders) sliders.set(k, { value: v, at: Date.now() });
      for (const [k, v] of snap.cursors) cursors.set(k, v);
      if (snap.focusedKey) focusedKey = snap.focusedKey;
      restoreIn(root);
    },
    preserve(root, fn) {
      const snap = this.snapshot(root);
      const out = fn();
      this.restore(root, snap);
      return out;
    },
  };
})();
