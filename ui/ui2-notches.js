// ---- panel notches ----------------------------------------------------------
// One mechanism for every collapsible control panel. A panel declares the side
// it sits on (data-fold), its name (data-fold-label) and optionally the
// splitter beside it (data-fold-split = prev|next), hidden while folded. The
// notch is appended to the panel itself; panels whose content is re-rendered
// wholesale wear a .fold-box wrapper so the notch survives. Folded state
// persists per panel; a "fold" event lets owners react (the workspace stops
// its preview while folded). The name shows in a top-layer popover, so no
// clipping container or sheet can hide it.
const folds = store.get("folds", {});
const notchTip = Object.assign(document.createElement("div"), { id: "pnotch-tip" });
notchTip.setAttribute("popover", "manual");
notchTip.setAttribute("role", "tooltip");
document.body.append(notchTip);
const foldKey = (p) => p.dataset.foldKey || p.id;
function tipShow(n) {
  const p = n.parentElement;
  notchTip.textContent = p.dataset.foldLabel;
  if (!notchTip.matches(":popover-open")) notchTip.showPopover();
  const r = n.getBoundingClientRect(), t = notchTip.getBoundingClientRect(), gap = 8;
  const side = matchMedia("(max-width: 860px)").matches && p.classList.contains("p2b") ? "bottom" : p.dataset.fold;
  let x, y;
  if (side === "left") { x = r.right + gap; y = r.top + r.height / 2 - t.height / 2; }
  else if (side === "right") { x = r.left - t.width - gap; y = r.top + r.height / 2 - t.height / 2; }
  else if (side === "top") { x = r.left + r.width / 2 - t.width / 2; y = r.bottom + gap; }
  else { x = r.left + r.width / 2 - t.width / 2; y = r.top - t.height - gap; }
  notchTip.style.left = Math.max(4, Math.min(innerWidth - t.width - 4, x)) + "px";
  notchTip.style.top = Math.max(4, Math.min(innerHeight - t.height - 4, y)) + "px";
}
function tipHide() { if (notchTip.matches(":popover-open")) notchTip.hidePopover(); }
function foldSet(p, folded, persist = true) {
  if (!p) return;
  if (p.classList.contains("folded") === folded) return;
  p.classList.toggle("folded", folded);
  const n = $(":scope > .pnotch", p);
  n?.setAttribute("aria-expanded", String(!folded));
  n?.setAttribute("aria-label", (folded ? "Show " : "Hide ") + p.dataset.foldLabel);
  const split = p.dataset.foldSplit === "prev" ? p.previousElementSibling : p.dataset.foldSplit === "next" ? p.nextElementSibling : null;
  split?.classList.toggle("fold-hide", folded);
  if (persist && foldKey(p)) {
    if (folded) folds[foldKey(p)] = 1; else delete folds[foldKey(p)];
    store.set("folds", folds);
  }
  p.dispatchEvent(new CustomEvent("fold", { detail: { folded } }));
  if (n && notchTip.matches(":popover-open")) requestAnimationFrame(() => n.matches(":hover, :focus-visible") ? tipShow(n) : tipHide());
}
const foldToggle = (p) => foldSet(p, !p.classList.contains("folded"));
function foldMount(root = document) {
  for (const p of $$("[data-fold]", root)) {
    if ($(":scope > .pnotch", p)) continue;
    const label = p.dataset.foldLabel;
    const n = document.createElement("button");
    n.type = "button";
    n.className = "pnotch";
    if (p.id) n.setAttribute("aria-controls", p.id);
    n.setAttribute("aria-expanded", "true");
    n.setAttribute("aria-label", "Hide " + label);
    n.addEventListener("click", () => foldToggle(p));
    n.addEventListener("pointerenter", () => tipShow(n));
    n.addEventListener("pointerleave", tipHide);
    n.addEventListener("focus", () => { if (n.matches(":focus-visible")) tipShow(n); });
    n.addEventListener("blur", tipHide);
    p.append(n);
    if (folds[foldKey(p)]) foldSet(p, true, false);
    cmd("toggle " + label.toLowerCase(), () => foldToggle(p), "panel");
  }
}
addEventListener("scroll", tipHide, true);

// ---- AI field notches -------------------------------------------------------
// A small ✦ AI tab pinned to a field's top-right corner. Clicking it opens a
// panel that knows the field's label, its purpose (data-notch-context) and
// its current contents, so the user can ask about what is in the field — or
// have the AI rewrite the contents and apply the result back to the field.
let notchField = null, notchReplacement = null;

function notchHostFor(field) {
  const existing = field.closest(".notch-host");
  if (existing) return existing;
  const host = document.createElement("div");
  host.className = "notch-host";
  if (field.classList.contains("grow")) { host.style.display = "flex"; host.style.flex = "1"; }
  field.parentNode.insertBefore(host, field);
  host.appendChild(field);
  field.style.flex = "1";
  field.style.width = "100%";
  return host;
}

function mountNotches() {
  for (const field of $$("[data-notch]")) {
    if (field.dataset.notchMounted) continue;
    field.dataset.notchMounted = "1";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ai-notch";
    btn.textContent = "✦ AI";
    btn.title = "Ask AI about this field";
    btn.setAttribute("aria-label", "Ask AI about this field");
    btn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openNotch(field); };
    notchHostFor(field).appendChild(btn);
  }
}

function notchLabel(field) {
  return field.dataset.notchLabel || field.getAttribute("aria-label") || field.id || "field";
}

function openNotch(field) {
  notchField = field;
  notchReplacement = null;
  // A modal <dialog> renders in the top layer, above everything outside
  // it — the shared panel included. When the field lives in a dialog,
  // move the panel inside that dialog so it stays reachable; otherwise
  // keep it at body level.
  const panel0 = $("#ai-notch-panel");
  const hostDlg = field.closest("dialog");
  if (hostDlg) { if (panel0.parentNode !== hostDlg) hostDlg.appendChild(panel0); }
  else if (panel0.parentNode !== document.body) document.body.appendChild(panel0);
  $("#anp-title").textContent = "✦ Ask AI — " + notchLabel(field);
  $("#anp-ctx").textContent = field.dataset.notchContext || "";
  const val = field.value ?? "";
  $("#anp-cur").textContent = val ? val.slice(0, 900) : "(empty)";
  $("#anp-ans").hidden = true;
  $("#anp-ans").textContent = "";
  $("#anp-apply-row").hidden = true;
  $("#ai-notch-panel").hidden = false;
  $("#anp-q").focus();
}

function closeNotch() {
  $("#ai-notch-panel").hidden = true;
  notchField = null;
}

async function askNotch() {
  if (!notchField) return;
  const q = $("#anp-q").value.trim();
  if (!q) return;
  const field = notchField;
  const btn = $("#anp-ask");
  btn.disabled = true;
  btn.textContent = "asking…";
  const ans = $("#anp-ans");
  ans.hidden = false;
  ans.textContent = "…";
  try {
    const sys = "You are an inline assistant inside the kono-router dashboard, helping the user with ONE form field.\n"
      + "Field: " + notchLabel(field) + "\n"
      + "What it is: " + (field.dataset.notchContext || "") + "\n"
      + "Current contents:\n" + (field.value || "(empty)") + "\n\n"
      + "Answer questions about this field and its contents briefly and concretely. If the user asks you to write, draft, fix or change the contents, output the COMPLETE new contents inside a single triple-backtick code block (no other code blocks), with at most one short sentence outside it.";
    const j = await req("/v1/chat/completions", { method: "POST", body: { model: $("#cmodel")?.value || KONO_CONFIG.models.auto, messages: [{ role: "system", content: sys }, { role: "user", content: q }] } });
    if (j?.error) throw new Error(cleanErrorText(j.error.message) || "chat failed");
    if (j?.kono?.degraded === true) throw new Error("all endpoints failed — try again shortly");
    const text = j?.choices?.[0]?.message?.content ?? "(no answer)";
    ans.textContent = text;
    const m = text.match(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/);
    notchReplacement = m ? m[1].replace(/\n$/, "") : null;
    $("#anp-apply-row").hidden = !notchReplacement;
    if (notchReplacement) $("#anp-note").textContent = "The AI proposed new contents — Apply replaces the field value.";
  } catch (e) {
    ans.textContent = "AI request failed: " + e.message;
  }
  btn.disabled = false;
  btn.textContent = "Ask";
}

$("#anp-ask").onclick = askNotch;
$("#anp-q").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); askNotch(); } });
$("#anp-close").onclick = closeNotch;
$("#anp-apply").onclick = () => {
  if (!notchField || notchReplacement === null) return;
  notchField.value = notchReplacement;
  notchField.dispatchEvent(new Event("input", { bubbles: true }));
  notchField.dispatchEvent(new Event("change", { bubbles: true }));
  $("#anp-cur").textContent = notchReplacement.slice(0, 900);
  $("#anp-note").textContent = "Applied to the field.";
  $("#anp-apply-row").hidden = true;
};
mountNotches();

