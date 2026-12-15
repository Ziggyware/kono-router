// View-state preservation across view updates: re-renders replace DOM
// and reset slider values, text cursor (focus+selection+scroll), any
// scrolled container's position (node replaced, children replaced and
// scroll reset/clamped, hidden->shown), and button/toggle focus. This
// tracks all of it by stable identity and restores replacements.
// Loads first. Surfaces owning scroll policy opt out with
// data-view-state-scroll="off". Intentional changes: accept(el) /
// acceptAll(root) after applying (incl. deliberate scroll-to-top);
// forgetSliders/forgetScroll(root) drops state. Untouched sliders
// never tracked; persistent containers re-scrolled only when the
// position was actually lost, so deliberate app scrolls stand.
(function () {
  if (globalThis.konoViewState) return;

  const TEXT_TYPES = new Set(["text","search","url","tel","email","password","number",""]);

  // -- identity
  // Identity: explicit key, else id (editor aria-label carries the file
  // path, so a file switch never inherits the previous caret), else
  // data attrs/name/aria scoped to nearest id ancestor, else position.
  function scopeOf(el) {
    let n = el.parentElement;
    while (n && !n.id) n = n.parentElement;
    return n ? "#" + n.id : "";
  }
  function identity(el) {
    if (!el || el.nodeType !== 1) return null;
    const explicit = el.getAttribute?.("data-view-state-key");
    if (explicit) return "key:" + explicit;
    const kind = el.tagName === "TEXTAREA" ? "textarea" : el.isContentEditable ? "editable" : "input:" + (el.type || "text").toLowerCase();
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
      .filter((p) => (p.tagName === "TEXTAREA" ? "textarea" : p.isContentEditable ? "editable" : "input:" + (p.type || "text").toLowerCase()) === kind);
    const idx = peers.indexOf(el);
    return idx >= 0 ? `${scope}|${kind}|#${idx}` : null;
  }

  // Scroll identity for any element; class-only containers keyed by
  // scope+tag+class signature+peer position, ancestor data key breaks
  // ties between repeated items. State classes excluded.
  const STATE_CLASSES = new Set("on open active hidden selected expanded collapsed running done live pinned focus focused hover dragging resizing".split(" "));
  function classSig(el) {
    return [...(el.classList || [])].filter((c) => !STATE_CLASSES.has(c)).join(".");
  }
  function scrollIdentity(el) {
    if (!el || el.nodeType !== 1) return null;
    // Opt-out is per-element: #thread owns its scroll, but nested
    // message scrollers inside it are still retained.
    if (el.getAttribute?.("data-view-state-scroll") === "off") return null;
    if (el === document.scrollingElement) return "scroll:document";
    const explicit = el.getAttribute?.("data-view-state-key");
    if (explicit) return "scroll:key:" + explicit;
    if (el.id) {
      const label = el.id === "wi-ed" ? "|" + (el.getAttribute("aria-label") || "") : "";
      return `scroll:id:${el.id}${label}`;
    }
    const scope = scopeOf(el);
    const ctx = el.closest?.("[data-tl-key],[data-id],[data-msg-id],[data-q-call],[data-patch-call],article[data-i]");
    const ctxKey = ctx && ctx !== el
      ? `|ctx=${ctx.getAttribute("data-tl-key") || ctx.getAttribute("data-id") || ctx.getAttribute("data-msg-id") || ctx.getAttribute("data-q-call") || ctx.getAttribute("data-patch-call") || ctx.getAttribute("data-i")}`
      : "";
    for (const attr of ["data-tl-key", "data-id", "data-key", "data-setting", "data-wtab", "data-tr-row", "data-f", "name"]) {
      const v = el.getAttribute?.(attr);
      if (v) return `${scope}|scroll|${el.tagName}|${attr}=${v}${ctxKey}`;
    }
    const aria = el.getAttribute?.("aria-label");
    if (aria) return `${scope}|scroll|${el.tagName}|aria=${aria}${ctxKey}`;
    const sig = classSig(el);
    if (!sig) return null;
    const root = (ctx && ctx !== el) ? ctx : (el.closest?.("[id]") || document.body);
    const first = sig.split(".")[0];
    const peers = [...(root.getElementsByClassName?.(first) || [])]
      .filter((p) => p.tagName === el.tagName && classSig(p) === sig);
    const idx = peers.indexOf(el);
    return idx >= 0 ? `${scope}|scroll|${el.tagName}|.${sig}|#${idx}${ctxKey}` : null;
  }

  const isSlider = (el) =>
    el?.tagName === "INPUT" && (el.type || "").toLowerCase() === "range";
  const isCursorField = (el) =>
    el?.tagName === "TEXTAREA" || el?.isContentEditable === true ||
    (el?.tagName === "INPUT" && TEXT_TYPES.has((el.type || "text").toLowerCase()));

  // -- tracked state
  const sliders = new Map(); // identity -> { value, at }
  const cursors = new Map(); // identity -> { start, end, dir, scrollTop, scrollLeft, value }
  let focusedKey = null, focusedEl = null;
  let restoring = 0; // mid-restore focusin must not overwrite the cursor
  const scrolls = new Map(), scrollEls = new Map(), pendingRestore = new Map();
  const trackedScrollEls = new Set(), trackedClasses = new Set();
  let userScrollIntentAt = 0, scrollObserver = null;

  function observeScrollEl(el) {
    if (typeof ResizeObserver === "undefined") return;
    if (!scrollObserver) {
      scrollObserver = new ResizeObserver((entries) => {
        for (const e of entries) {
          if (e.contentRect.width > 0 || e.contentRect.height > 0) {
            restoreScroll(e.target, "reset");
          }
        }
      });
    }
    try { scrollObserver.observe(el); } catch { /* detached */ }
  }
  function captureScroll(el) {
    if (restoring || !el || el.nodeType !== 1) return;
    const key = scrollIdentity(el);
    if (!key) return;
    const top = el.scrollTop || 0, left = el.scrollLeft || 0;
    const pending = pendingRestore.get(key);
    if (pending && Date.now() < pending.until &&
        userScrollIntentAt < pending.at &&
        (top !== pending.top || left !== pending.left)) {
      // Clamped echo of our restore: keep intended position.
      scrollEls.set(key, el); trackedScrollEls.add(el);
      return;
    }
    pendingRestore.delete(key);
    scrolls.set(key, { top, left, at: Date.now() });
    scrollEls.set(key, el);
    trackedScrollEls.add(el);
    for (const c of el.classList || []) if (!STATE_CLASSES.has(c)) trackedClasses.add(c);
    observeScrollEl(el);
    // Text field cursor record carries its scroll too.
    if (isCursorField(el)) {
      const ck = identity(el);
      const rec = ck && cursors.get(ck);
      if (rec) { rec.scrollTop = top; rec.scrollLeft = left; }
    }
  }
  // Repair only a lost position (0/clamped), never deliberate scrolls.
  function restoreScroll(el, mode) {
    if (!el || el.nodeType !== 1) return false;
    const key = scrollIdentity(el);
    const saved = key && scrolls.get(key);
    if (!saved) return false;
    scrollEls.set(key, el);
    trackedScrollEls.add(el);
    observeScrollEl(el);
    // Both modes repair only a lost axis (reset to 0 or clamped):
    // a replacement node starts at 0, so a non-zero position on it
    // was set deliberately by the app after insertion (go-to-line,
    // stick-to-bottom) and must stand.
    const maxTop = el.scrollHeight > el.clientHeight
      ? el.scrollHeight - el.clientHeight : null;
    const maxLeft = el.scrollWidth > el.clientWidth
      ? el.scrollWidth - el.clientWidth : null;
    const lostTop = saved.top > 0 &&
      ((el.scrollTop || 0) === 0 ||
        (maxTop != null && el.scrollTop >= maxTop - 1 && saved.top > maxTop + 1));
    const lostLeft = saved.left > 0 &&
      ((el.scrollLeft || 0) === 0 ||
        (maxLeft != null && el.scrollLeft >= maxLeft - 1 && saved.left > maxLeft + 1));
    if (!lostTop && !lostLeft) return false;
    const wantTop = lostTop ? saved.top : (el.scrollTop || 0);
    const wantLeft = lostLeft ? saved.left : (el.scrollLeft || 0);
    if ((el.scrollTop || 0) === wantTop && (el.scrollLeft || 0) === wantLeft) return false;
    pendingRestore.set(key, {
      top: wantTop, left: wantLeft, at: Date.now(), until: Date.now() + 800,
    });
    restoring++;
    try {
      if ((el.scrollTop || 0) !== wantTop) el.scrollTop = wantTop;
      if ((el.scrollLeft || 0) !== wantLeft) el.scrollLeft = wantLeft;
    } finally { restoring--; }
    return true;
  }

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
      captureScroll(el);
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
    captureScroll(el);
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

  // -- restore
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
      // Re-assert via the app handler so its state holds the value.
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    // Reclaim focus only when the update lost it; never steal.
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
    // Reclaim focus only when lost to the update; never steal.
    const mayFocus = wasFocused && (!active || active === document.body || active === el);
    // User-typed text reset by the re-render comes back too, except
    // editor/composer (state-backed; different text = intentional reload).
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
    // Scroll retained even when focus moved elsewhere (not stolen).
    if (saved.scrollTop != null && el.scrollTop !== saved.scrollTop) el.scrollTop = saved.scrollTop;
    if (saved.scrollLeft != null && el.scrollLeft !== saved.scrollLeft) el.scrollLeft = saved.scrollLeft;
    if (mayFocus) { focusedEl = el; }
  }
  // -- generic focus (buttons, toggles, summaries, links)
  // Refocus a replaced button/toggle/summary; never steal focus.
  const FOCUS_ATTRS = "data-task-pin data-task-cancel data-task-cancel-running data-open-conv data-rail-conv data-dequeue data-q-call data-q-answer data-patch-call data-act data-wtab data-tr-tab data-vs-tab data-fold data-id data-key data-setting data-mode data-theme data-i".split(" ");
  function focusIdentity(el) {
    if (!el || el.nodeType !== 1 || el === document.body) return null;
    const explicit = el.getAttribute?.("data-view-state-key");
    if (explicit) return "focus:key:" + explicit;
    if (el.id) return "focus:id:" + el.id;
    const scope = scopeOf(el);
    const ctx = el.closest?.("[data-tl-key],[data-q-call],[data-patch-call],article[data-i]");
    const ctxKey = ctx && ctx !== el
      ? `|ctx=${ctx.getAttribute("data-tl-key") || ctx.getAttribute("data-q-call") || ctx.getAttribute("data-patch-call") || ctx.getAttribute("data-i")}`
      : "";
    for (const attr of FOCUS_ATTRS) {
      const v = el.getAttribute?.(attr);
      if (v) return `${scope}|focus|${el.tagName}|${attr}=${v}${ctxKey}`;
    }
    const aria = el.getAttribute?.("aria-label");
    const text = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 60);
    if (aria || text) {
      return `${scope}|focus|${el.tagName}|.${classSig(el)}|${aria || text}${ctxKey}`;
    }
    return null;
  }
  let genericFocus = null; // { key, el, goneAt }
  function restoreGenericFocus(node) {
    if (!genericFocus || genericFocus.el?.isConnected) return;
    if (!genericFocus.goneAt) genericFocus.goneAt = Date.now();
    if (Date.now() - genericFocus.goneAt > 15000) return; // stale: no surprise refocus
    const active = document.activeElement;
    if (active && active !== document.body) return; // focus moved deliberately
    const candidates = [];
    const sel = "button,[role='button'],summary,a[href],[tabindex],select";
    if (node.matches?.(sel)) candidates.push(node);
    node.querySelectorAll?.(sel).forEach((el) => candidates.push(el));
    for (const el of candidates) {
      if (el.disabled) continue;
      if (focusIdentity(el) === genericFocus.key) {
        restoring++;
        try { el.focus({ preventScroll: true }); } finally { restoring--; }
        genericFocus = { key: genericFocus.key, el };
        return;
      }
    }
  }

  function scrollCandidateSelector() {
    let sel = "[id],[data-view-state-key],[aria-label],textarea,input,[contenteditable]";
    const classes = [...trackedClasses].slice(0, 80)
      .map((c) => "." + (globalThis.CSS?.escape ? CSS.escape(c) : c.replace(/[^\w-]/g, "\\$&")));
    if (classes.length) sel += "," + classes.join(",");
    return sel;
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
    if (scrolls.size) {
      const seen = new Set();
      const cand = [node];
      node.querySelectorAll?.(scrollCandidateSelector())
        .forEach((el) => cand.push(el));
      for (const el of cand) {
        if (seen.has(el)) continue;
        seen.add(el);
        restoreScroll(el, "replace");
      }
    }
    restoreGenericFocus(node);
  }

  // -- tracking listeners (capture: run before app handlers)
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
    if (!restoring && e.target?.nodeType === 1 && e.target !== document.body) {
      const key = focusIdentity(e.target);
      if (key) genericFocus = { key, el: e.target };
    }
  }, true);
  for (const type of ["keyup", "click", "select", "pointerup", "touchend"]) {
    document.addEventListener(type, (e) => {
      if (document.activeElement === e.target) captureCursor(e.target);
    }, true);
  }
  document.addEventListener("selectionchange", () => {
    const a = document.activeElement;
    if (a && isCursorField(a)) captureCursor(a);
  });
  // Capture phase: scroll does not bubble, this sees nested scrollers.
  document.addEventListener("scroll", (e) => {
    const el = e.target?.nodeType === 1 ? e.target : document.scrollingElement;
    if (el) captureScroll(el);
  }, true);
  for (const type of ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"]) {
    document.addEventListener(type, () => { userScrollIntentAt = Date.now(); },
      { capture: true, passive: true });
  }

  // -- replacement watcher
  // Child-list only (streaming churn must not pay). Added subtrees are
  // scanned for tracked identities; also covers moved focused nodes.
  new MutationObserver((muts) => {
    const checked = new Set();
    for (const m of muts) {
      for (const n of m.addedNodes) restoreIn(n);
      // Persistent scrollers: repair only an actually-lost position.
      let n = m.target;
      while (n && n.nodeType === 1) {
        if (!checked.has(n)) {
          checked.add(n);
          if (trackedScrollEls.has(n) || n.id ||
              n.hasAttribute?.("data-view-state-key")) {
            restoreScroll(n, "reset");
          }
        }
        n = n.parentElement;
      }
    }
    if (scrolls.has("scroll:document")) {
      restoreScroll(document.scrollingElement, "reset");
    }
    // Prune tracked elements a re-render replaced for good.
    if (trackedScrollEls.size > 64) {
      const live = new Set(scrollEls.values());
      for (const el of trackedScrollEls) {
        if (!el.isConnected && !live.has(el)) {
          trackedScrollEls.delete(el);
          try { scrollObserver?.unobserve(el); } catch { /* gone */ }
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // -- public API
  function controlsIn(root) {
    const out = [];
    if (!root) return out;
    if (isSlider(root) || isCursorField(root)) out.push(root);
    root.querySelectorAll?.("input,textarea,[contenteditable]")
      .forEach((el) => out.push(el));
    return out;
  }
  function scrollContainersIn(root) {
    const out = [];
    if (!root || root.nodeType !== 1) return out;
    const consider = (el) => {
      if ((el.scrollTop || 0) !== 0 || (el.scrollLeft || 0) !== 0 ||
          el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth ||
          scrolls.has(scrollIdentity(el))) out.push(el);
    };
    consider(root);
    root.querySelectorAll?.("*").forEach(consider);
    return out;
  }
  globalThis.konoViewState = {
    identity,
    scrollIdentity,
    captureScroll,
    // Intentional change: tracked state follows the DOM.
    accept(el) {
      if (!el || el.nodeType !== 1) return;
      if (isSlider(el)) captureSlider(el);
      else if (isCursorField(el)) {
        const key = identity(el);
        if (key) cursors.delete(key);
      }
      const sk = scrollIdentity(el);
      if (sk) {
        pendingRestore.delete(sk);
        scrolls.set(sk, { top: el.scrollTop || 0, left: el.scrollLeft || 0, at: Date.now() });
        scrollEls.set(sk, el);
        trackedScrollEls.add(el);
        observeScrollEl(el);
      }
    },
    acceptAll(root) {
      for (const el of controlsIn(root)) this.accept(el);
      for (const el of scrollContainersIn(root)) this.accept(el);
    },
    // Controls only: a re-render that must accept rendered slider/cursor
    // state but retain scroll positions (model menu).
    acceptControls(root) { for (const el of controlsIn(root)) this.accept(el); },
    forgetSliders(root) {
      for (const el of controlsIn(root)) {
        if (!isSlider(el)) continue;
        const key = identity(el);
        if (key) sliders.delete(key);
      }
    },
    forgetScroll(root) {
      for (const el of scrollContainersIn(root)) {
        const key = scrollIdentity(el);
        if (key) { scrolls.delete(key); scrollEls.delete(key); pendingRestore.delete(key); }
      }
    },
    // Snapshot/restore around a known re-render (scroll+controls+focus).
    snapshot(root) {
      const snap = {
        sliders: new Map(), cursors: new Map(), scrolls: new Map(),
        focusedKey, genericFocus,
      };
      for (const el of controlsIn(root)) {
        const key = identity(el);
        if (!key) continue;
        if (isSlider(el)) snap.sliders.set(key, String(el.value));
        else if (isCursorField(el)) {
          if (document.activeElement === el) captureCursor(el);
          if (cursors.has(key)) snap.cursors.set(key, cursors.get(key));
        }
      }
      for (const el of scrollContainersIn(root)) {
        const key = scrollIdentity(el);
        if (key) snap.scrolls.set(key, { top: el.scrollTop || 0, left: el.scrollLeft || 0, at: Date.now() });
      }
      return snap;
    },
    restore(root, snap) {
      if (!snap) return;
      for (const [k, v] of snap.sliders) sliders.set(k, { value: v, at: Date.now() });
      for (const [k, v] of snap.cursors) cursors.set(k, v);
      for (const [k, v] of snap.scrolls || []) scrolls.set(k, v);
      if (snap.focusedKey) focusedKey = snap.focusedKey;
      if (snap.genericFocus) genericFocus = snap.genericFocus;
      if (root?.nodeType === 1) restoreScroll(root, "replace");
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
