// Custom control wrapper: every repeated input type gets one wrapper
// customized for its type, with the native input kept inside so value,
// validity, labels, keyboard and form behavior stay native.
//   select   -> chevron
//   color    -> swatch + hex readout
//   checkbox -> switch track/knob
//   number   -> - / + steppers (min/max/step honored)
//   password -> show/hide toggle
//   text/search/url -> clear button when filled
//   range    -> value readout
(function () {
  const SKIP = "#wi-ed,.composer *,#thread *,#wsp-ed *,.kctl *";
  const TYPES = new Set(["select", "color", "checkbox", "number", "password", "text", "search", "url", "range"]);

  function kindOf(input) {
    if (input.tagName === "SELECT") return "select";
    return (input.type || "text").toLowerCase();
  }
  function btn(cls, label, text) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "kctl-btn " + cls;
    b.setAttribute("aria-label", label);
    b.title = label;
    b.textContent = text;
    b.tabIndex = -1;
    return b;
  }
  function fire(input) {
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function wrap(input) {
    if (!input || input.dataset.kctl) return input?.closest?.(".kctl") || input;
    const kind = kindOf(input);
    if (!TYPES.has(kind)) return input;
    input.dataset.kctl = kind;
    const w = document.createElement("span");
    w.className = "kctl kctl-" + kind;
    input.before(w);
    w.append(input);
    const sync = () => {
      w.classList.toggle("is-disabled", !!input.disabled);
      w.classList.toggle("is-filled", !!String(input.value ?? "").length);
      w.classList.toggle("is-checked", kind === "checkbox" && !!input.checked);
      const hex = w.querySelector(".kctl-hex");
      if (hex) hex.textContent = String(input.value || "").toUpperCase();
      const val = w.querySelector(".kctl-val");
      if (val) val.textContent = String(input.value ?? "");
    };
    w._kctlSync = sync;
    input.addEventListener("input", sync);
    input.addEventListener("change", sync);

    if (kind === "select") {
      const chev = document.createElement("span");
      chev.className = "kctl-chev";
      chev.setAttribute("aria-hidden", "true");
      chev.textContent = "▾";
      w.append(chev);
    } else if (kind === "color") {
      const hex = document.createElement("span");
      hex.className = "kctl-hex";
      w.append(hex);
    } else if (kind === "checkbox") {
      const track = document.createElement("span");
      track.className = "kctl-track";
      track.setAttribute("aria-hidden", "true");
      track.innerHTML = '<span class="kctl-knob"></span>';
      w.append(track);
    } else if (kind === "number") {
      const dec = btn("kctl-dec", "Decrease", "−");
      const inc = btn("kctl-inc", "Increase", "+");
      const stepBy = (dir) => {
        if (input.disabled) return;
        const step = Number(input.step) > 0 ? Number(input.step) : 1;
        const min = input.min === "" ? -Infinity : Number(input.min);
        const max = input.max === "" ? Infinity : Number(input.max);
        const cur = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : 0;
        input.value = String(Math.min(max, Math.max(min, cur + dir * step)));
        fire(input);
        sync();
      };
      dec.addEventListener("click", () => stepBy(-1));
      inc.addEventListener("click", () => stepBy(1));
      w.prepend(dec);
      w.append(inc);
    } else if (kind === "password") {
      const eye = btn("kctl-eye", "Show password", "◉");
      eye.addEventListener("click", () => {
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        eye.textContent = show ? "◎" : "◉";
        eye.setAttribute("aria-label", show ? "Hide password" : "Show password");
        input.focus();
      });
      w.append(eye);
    } else if (kind === "range") {
      const val = document.createElement("span");
      val.className = "kctl-val";
      w.append(val);
    } else {
      const clear = btn("kctl-clear", "Clear", "×");
      clear.addEventListener("click", () => {
        if (input.disabled) return;
        input.value = "";
        fire(input);
        sync();
        input.focus();
      });
      w.append(clear);
    }
    sync();
    return w;
  }

  function enhance(root = document) {
    const els = root.querySelectorAll?.("input,select") || [];
    for (const input of els) {
      if (input.closest(SKIP) || input.type === "hidden" || input.type === "file") continue;
      // Only repeated/form controls: settings, dialogs, panels — not
      // one-off inline editors (those carry their own chrome).
      if (!input.closest("#v-settings,#settings,.sheet,dialog,.setrow,.panel,form")) continue;
      wrap(input);
    }
  }
  function syncAll() {
    for (const w of document.querySelectorAll(".kctl")) w._kctlSync?.();
  }
  globalThis.konoControlWrap = wrap;
  globalThis.konoControlEnhance = enhance;
  globalThis.konoControlSyncAll = syncAll;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => enhance());
  else enhance();
  // Panels/dialogs render controls later; wrap new ones as they appear.
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      if (n.nodeType !== 1 || n.classList?.contains("kctl")) continue;
      const fresh = (n.matches?.("input,select") && !n.dataset.kctl)
        || n.querySelector?.("input:not([data-kctl]),select:not([data-kctl])");
      if (fresh) enhance(n.parentElement || document);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
