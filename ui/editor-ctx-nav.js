// Editor context menu DOM layer: item/submenu rendering and keyboard
// navigation, split from editor-ctx-menu.js to stay under the 24 KB
// cohesive ceiling; loaded immediately before it. The menu slice owns
// open/close, actions, and the preview dialog; this slice only builds
// the buttons (44px targets via .wi-ctx-item in ui/editor.css) and moves
// focus. Disabled items render disabled; collapsed submenus are hidden
// and their items are unreachable by keyboard until opened.
function ctxMenuRender(items, container, onLeaf) {
  for (const it of items) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "wi-ctx-item"; b.setAttribute("role", "menuitem");
    b.disabled = !it.enabled;
    b.innerHTML = `<span class="wi-ctx-label"></span>${it.hint ? `<span class="wi-ctx-hint"></span>` : ""}${it.children ? `<span class="wi-ctx-arrow" aria-hidden="true">▸</span>` : ""}`;
    b.querySelector(".wi-ctx-label").textContent = it.label;
    if (it.hint) b.querySelector(".wi-ctx-hint").textContent = it.hint;
    if (it.children) { b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false"); }
    container.append(b);
    if (it.children) {
      const sub = document.createElement("div");
      sub.className = "wi-ctx-sub"; sub.setAttribute("role", "menu"); sub.hidden = true;
      ctxMenuRender(it.children, sub, onLeaf);
      container.append(sub);
      b.addEventListener("click", () => {
        const open = sub.hidden;
        container.querySelectorAll(":scope > .wi-ctx-sub").forEach((s) => { s.hidden = true; });
        container.querySelectorAll(":scope > [aria-haspopup]").forEach((p) => p.setAttribute("aria-expanded", "false"));
        sub.hidden = !open;
        b.setAttribute("aria-expanded", String(open));
        if (open) sub.querySelector("button:not(:disabled)")?.focus();
      });
    } else {
      b.addEventListener("click", () => onLeaf(it.id));
    }
  }
}
function ctxMenuKey(e, menuEl, closeMenu) {
  // Visible = enabled, not in a collapsed submenu. (offsetParent is null
  // throughout a fixed menu in some engines/jsdom; it killed arrow keys.)
  const buttons = [...menuEl.querySelectorAll("button:not(:disabled)")].filter((b) => !b.closest("[hidden]"));
  const idx = buttons.indexOf(document.activeElement);
  const active = document.activeElement;
  const closeSub = (sub) => {
    sub.hidden = true;
    sub.previousElementSibling?.setAttribute("aria-expanded", "false");
    sub.previousElementSibling?.focus();
  };
  if (e.key === "Escape") {
    e.preventDefault();
    const sub = active?.closest(".wi-ctx-sub");
    if (sub) closeSub(sub); else closeMenu(true);
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const step = e.key === "ArrowDown" ? 1 : -1;
    buttons[idx < 0 ? (step > 0 ? 0 : buttons.length - 1) : (idx + step + buttons.length) % buttons.length]?.focus();
  } else if (e.key === "Home" || e.key === "End") {
    e.preventDefault(); buttons[e.key === "Home" ? 0 : buttons.length - 1]?.focus();
  } else if (e.key === "ArrowRight") {
    if (active?.getAttribute("aria-haspopup") !== "menu") return; // leaf: never run it
    e.preventDefault();
    const sub = active.nextElementSibling;
    if (sub?.hidden) active.click(); else sub?.querySelector("button:not(:disabled)")?.focus();
  } else if (e.key === "ArrowLeft") {
    const sub = active?.closest(".wi-ctx-sub") ??
      (active?.getAttribute("aria-expanded") === "true" ? active.nextElementSibling : null);
    if (!sub) return;
    e.preventDefault(); closeSub(sub);
  } else if (/^[a-z]$/i.test(e.key)) {
    const letter = e.key.toLowerCase();
    const ordered = [...buttons.slice(idx + 1), ...buttons.slice(0, idx + 1)];
    ordered.find((b) => b.textContent.trim().toLowerCase().startsWith(letter))?.focus();
  }
}
globalThis.ctxMenuDom = { render: ctxMenuRender, key: ctxMenuKey };
