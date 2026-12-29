const preferenceFields = $("#preference-fields");
// Not rendered as separate controls: the 48 timing_* keys are a defaults
// table only (konoTiming() fallbacks), and the tool-output display keys are
// owned by the Show-me behavior choice (synced into preferences by
// syncShowMeToPreferences in ui/task-modes.js).
const UNRENDERED_PREFERENCE_KEYS = new Set(["toolOutputChars", "toolCallsExpanded", "toolOutputExpanded",
  "improve", "improveInterval"]); // legacy boost scheduling no longer runs
// Superfluous/never-changed controls collapse into one Advanced
// disclosure per group: custom color wells (interface, components,
// editor tokens/chrome/popup) and focus/popup micro-tuning. The
// settings that matter stay visible; search opens the disclosure.
const ADVANCED_PREFERENCE = (key, rule) =>
  rule.color === true ||
  /^(component\w+Custom|editorTokenCustom|editorChromeCustom|editorPopupCustom|uiFocus\w+|editorPopupWidth|editorSuggestionCount|editorSuggestionDelay)$/.test(key);
const advancedBoxes = new Map();
function advancedBox(container) {
  let box = advancedBoxes.get(container);
  if (!box) {
    box = document.createElement("details");
    box.className = "set-advanced";
    box.innerHTML = `<summary>Advanced colors &amp; micro-tuning</summary>`;
    const inner = document.createElement("div");
    box.append(inner);
    box._inner = inner;
    advancedBoxes.set(container, box);
    container?.append(box);
  }
  return box._inner;
}
for (const [key, rule] of Object.entries(PREFERENCES)) {
  if (key.startsWith("timing_") || UNRENDERED_PREFERENCE_KEYS.has(key)) continue;
  const row = document.createElement("label");
  row.className = "setrow";
  const copy = document.createElement("span");
  const title = document.createElement("span");
  title.className = "lbl";
  title.textContent = rule.label;
  copy.append(title);
  if (rule.hint) {
    const hint = document.createElement("small");
    hint.className = "dim";
    hint.id = `pref-${key}-hint`;
    hint.textContent = rule.hint;
    copy.append(hint);
  }
  const input = document.createElement(rule.choices ? "select" : "input");
  input.id = `pref-${key}`;
  if (rule.hint) input.setAttribute("aria-describedby", `pref-${key}-hint`);
  if (rule.choices) {
    for (const [value, label] of Object.entries(rule.choices)) input.add(new Option(label, value));
  } else if (rule.color) input.type = "color";
  else if (typeof rule.default === "boolean") input.type = "checkbox";
  else { input.type = "number"; input.min = rule.min; input.max = rule.max; input.step = "1"; input.required = true; }
  input.addEventListener("change", () => {
    if (!input.reportValidity()) return;
    const value = input.type === "checkbox" ? input.checked : input.type === "number" ? input.valueAsNumber : input.value;
    preferences = parsePreferences({ ...preferences, [key]: value });
    persistPreferences(rule.group);
    applyPreferences();
    if (rule.group === "tool-output") for (const article of $$("#thread > article[data-i]")) {
      const i = Number(article.dataset.i); if (conv.messages[i]) paint(article, conv.messages[i], i);
    }
  });
  row.append(copy, globalThis.konoControlWrap ? konoControlWrap(input) : input);
  const container = (rule.group === "how-it-works" ? $("#how-preference-fields") : rule.group === "appearance" ? $("#appearance-preference-fields") : rule.group === "components" ? $("#component-preference-fields") : rule.group === "source" ? $("#source-preference-fields") : rule.group === "editor" ? $("#editor-preference-fields") : rule.group === "research" ? $("#research-preference-fields") : preferenceFields);
  (ADVANCED_PREFERENCE(key, rule) ? advancedBox(container) : container)?.append(row);
}
function persistPreferences(group) {
  const saved = store.set("preferences", preferences);
  const status = { appearance: '#appearance-preference-status', components: '#component-preference-status', editor: '#editor-preference-status', source: '#source-preference-status', research: '#research-preference-status' }[group] || '#preference-status';
  const _st=$(status); if(_st) _st.textContent = saved ? "Saved on this device." : "Not saved: browser storage is unavailable. Changes apply until reload.";
}
function applyPreferences() {
  globalThis.improvementSettings?.();
  for (const key of Object.keys(PREFERENCES)) {
    const input = $(`#pref-${key}`);
    if (!input) continue; // unrendered keys (timing_*, show-me display) have no control
    if (input.type === "checkbox") input.checked = preferences[key];
    else input.value = preferences[key];
  }
  document.documentElement.dataset.readingWidth = preferences.width;
  document.documentElement.dataset.editorTheme = preferences.editorTheme;
  // Editor colors live on #wsp-ed only, never :root: root-level editor
  // variables leaked into any unscoped UI rule referencing them.
  const edPane = $("#wsp-ed") || document.documentElement;
  // Explicit decoupling exception: chat code blocks use the editor
  // theme, so custom editor vars land on #thread too (code only —
  // chat prose keeps the interface theme).
  const chatPane = $("#thread");
  document.documentElement.dataset.uiTheme = preferences.uiTheme;
  // Look-and-feel (settings → Environment · General): Corner style / Surface depth / Accent glow / Film grain.
  const rootEl = document.documentElement;
  rootEl.dataset.corner = preferences.uiCorner || "standard";
  rootEl.dataset.depth = preferences.uiDepth || "standard";
  rootEl.dataset.accentGlow = preferences.uiAccentGlow ? "on" : "off";
  rootEl.dataset.grain = preferences.uiGrain ? "on" : "off";
  for (const [key, name] of Object.entries({editorBackground: 'background', editorText: 'text', editorKeyword: 'keyword', editorString: 'string', editorNumber: 'number', editorComment: 'comment', editorFunction: 'function'})) {
    document.documentElement.style.removeProperty('--editor-custom-' + name);
    edPane.style.setProperty('--editor-custom-' + name, preferences[key]);
    chatPane?.style.setProperty('--editor-custom-' + name, preferences[key]);
    $(`#pref-${key}`).disabled = preferences.editorTheme !== 'custom';
  }
  for (const t of (globalThis.KONO_EDITOR_TOKENS || [])) {
    if (preferences.editorTokenCustom) { edPane.style.setProperty(t.css, preferences[t.key]); chatPane?.style.setProperty(t.css, preferences[t.key]); }
    else { edPane.style.removeProperty(t.css); chatPane?.style.removeProperty(t.css); }
    const input = $(`#pref-${t.key}`); if (input) input.disabled = !preferences.editorTokenCustom;
  }
  const root = document.documentElement;
  for (const [key, token] of Object.entries({uiBackground:'bg', uiSurface:'bg-2', uiSurfaceAlt:'bg-3', uiText:'fg', uiMuted:'dim', uiBorder:'line', uiAccent:'acc', uiSuccess:'ok', uiWarning:'warn', uiError:'bad'})) {
    if (preferences.uiPalette === 'custom') root.style.setProperty('--' + token, preferences[key]);
    else root.style.removeProperty('--' + token);
    $(`#pref-${key}`).disabled = preferences.uiPalette !== 'custom';
  }
  // Chat prose reads --text (cli.css), not --fg: a custom palette must
  // drive both, or message text keeps the dark-theme default and goes
  // invisible on a light custom background.
  for (const [token, value] of Object.entries({text:preferences.uiText, 'ui-text':preferences.uiText, mid:preferences.uiMuted, 'line-2':preferences.uiBorder, 'acc-line':preferences.uiAccent, 'acc-soft':`color-mix(in srgb, ${preferences.uiAccent} 18%, ${preferences.uiSurface})`})) {
    if (preferences.uiPalette === 'custom') root.style.setProperty('--' + token, value); else root.style.removeProperty('--' + token);
  }
  const sansFonts = { system: 'system-ui, -apple-system, "Segoe UI", sans-serif', humanist: '"Trebuchet MS", Verdana, sans-serif', serif: 'Georgia, "Times New Roman", serif' };
  const monoFonts = { system: 'ui-monospace, Consolas, monospace', classic: '"Courier New", monospace' };
  root.style.setProperty('--sans', sansFonts[preferences.uiFont]);
  root.style.setProperty('--mono', monoFonts[preferences.uiMonoFont]);
  root.style.removeProperty('--editor-font-family'); edPane.style.setProperty('--editor-font-family', monoFonts[preferences.editorFontFamily]);
  root.style.setProperty('--ui-focus-width', preferences.uiFocusWidth + 'px');
  if (preferences.uiFocusCustom) root.style.setProperty('--ui-focus-color', preferences.uiFocusColor);
  else root.style.removeProperty('--ui-focus-color');
  $('#pref-uiFocusColor').disabled = !preferences.uiFocusCustom;
  for (const component of ['Nav','User','Assistant','Composer','Workspace']) root.dataset['component' + component] = preferences['component' + component + 'Custom'] ? 'custom' : 'default';
  for (const [key, token] of Object.entries({componentNavBg:'nav-bg', componentNavText:'nav-text', componentUserBg:'user-bg', componentUserText:'user-text', componentAssistantBg:'assistant-bg', componentAssistantText:'assistant-text', componentComposerBg:'composer-bg', componentComposerText:'composer-text', componentWorkspaceBg:'workspace-bg', componentWorkspaceText:'workspace-text'})) {
    root.style.setProperty('--component-' + token, preferences[key]);
    const component = key.match(/^component(Nav|User|Assistant|Composer|Workspace)/)[1];
    $(`#pref-${key}`).disabled = !preferences['component' + component + 'Custom'];
  }
  for (const [key, token, unit] of [['chatFontSize','chat-font-size','px'], ['chatLineHeight','chat-line-height','%'], ['chatMessageGap','chat-gap','px'], ['composerRadius','composer-radius','px'], ['workspaceTreeFont','tree-font-size','px'], ['workspaceTreeRow','tree-row-height','px'], ['workspaceConsoleFont','console-font-size','px'], ]) root.style.setProperty('--' + token, preferences[key] + unit);
  root.style.removeProperty('--editor-popup-width'); edPane.style.setProperty('--editor-popup-width', preferences.editorPopupWidth + 'px');
  root.dataset.editorChrome = preferences.editorChromeCustom ? 'custom' : 'default';
  root.style.removeProperty('--editor-font-size'); edPane.style.setProperty('--editor-font-size', preferences.editorFontSize + 'px');
  root.style.removeProperty('--editor-line-height'); edPane.style.setProperty('--editor-line-height', String(preferences.editorLineHeight / 100));
  root.style.removeProperty('--editor-tab-size'); edPane.style.setProperty('--editor-tab-size', String(preferences.editorTabSize));
  root.dataset.editorMinimap = preferences.editorMinimap === false ? 'off' : 'on';
  root.dataset.editorAdorn = preferences.editorAdornments === false ? 'off' : 'on';
  root.dataset.editorGuides = preferences.editorIndentGuides === false ? 'off' : 'on';
  root.dataset.editorRules = preferences.editorRules === false ? 'off' : 'on';
  for (const [key, name] of Object.entries({editorChromeBackground:'background', editorChromeText:'text', editorChromeBorder:'border'})) {
    root.style.removeProperty('--editor-chrome-' + name);
    if (preferences.editorChromeCustom) edPane.style.setProperty('--editor-chrome-' + name, preferences[key]);
    else edPane.style.removeProperty('--editor-chrome-' + name);
    $(`#pref-${key}`).disabled = !preferences.editorChromeCustom;
  }
  for (const [key, name] of Object.entries({editorPopupBackground:'background', editorPopupText:'text', editorPopupSelection:'selection'})) {
    root.style.removeProperty('--editor-popup-' + name);
    if (preferences.editorPopupCustom) edPane.style.setProperty('--editor-popup-' + name, preferences[key]);
    else edPane.style.removeProperty('--editor-popup-' + name);
    $(`#pref-${key}`).disabled = !preferences.editorPopupCustom;
  }
  $("#cinput").spellcheck = preferences.spellcheck;
  if (!preferences.drafts) store.del("draft");
  $("#send-hint").textContent = preferences.send === "enter" ? "Enter to send · Shift + Enter for a new line" : "Ctrl / ⌘ + Enter to send";
  for (const article of $$("#thread > article[data-i]")) {
    article.querySelector(".message-time")?.remove();
    const message = conv.messages[Number(article.dataset.i)];
    if (message) appendMessageTime(article, message);
  }
  globalThis.konoControlSyncAll?.();
}
for (const [id, group] of [['#reset-appearance-preferences', 'appearance'], ['#reset-component-preferences', 'components'], ['#reset-editor-preferences', 'editor']]) {
  $(id).addEventListener('click', () => {
    const next = { ...preferences };
    for (const [key, rule] of Object.entries(PREFERENCES)) if (rule.group === group) next[key] = rule.default;
    preferences = parsePreferences(next); persistPreferences(group); applyPreferences();
  });
}
$("#reset-preferences")?.addEventListener("click", () => {
  preferences = parsePreferences(null);
  persistPreferences();
  applyPreferences();
});
// Export / import all preferences as JSON (schema-validated on import).
(() => {
  const anchor = $("#reset-preferences");
  if (!anchor || $("#export-preferences")) return;
  const row = document.createElement("div");
  row.className = "row";
  row.setAttribute("style", "display:flex;gap:8px;margin-top:4px;flex-wrap:wrap");
  row.innerHTML = `<button type="button" class="btn q" id="export-preferences">Export settings JSON</button>
    <button type="button" class="btn q" id="import-preferences">Import settings JSON</button>
    <input type="file" id="import-preferences-file" accept="application/json,.json" hidden aria-label="Import settings JSON file">`;
  if (typeof anchor.after !== "function" || typeof row.querySelector !== "function") return;
  anchor.after(row);
  row.querySelector("#export-preferences").onclick = () => {
    const blob = new Blob([serializePreferences(preferences)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "kono-preferences.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const file = row.querySelector("#import-preferences-file");
  row.querySelector("#import-preferences").onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files?.[0];
    file.value = "";
    if (!f) return;
    if (f.size > 262144) { toast("settings import failed: file over 256 KB", true); return; }
    const result = parseImportedPreferences(await f.text());
    if (!result.ok) { toast("settings import failed: " + result.error, true); return; }
    preferences = result.preferences;
    persistPreferences();
    applyPreferences();
    toast(`settings imported: ${result.accepted} applied${result.ignored.length ? `, ${result.ignored.length} unknown ignored` : ""}`);
  };
})();
// Cross-tab sync: another tab's settings change applies here live.
if (typeof addEventListener === "function") addEventListener("storage", (e) => {
  if (e.key !== "nk.preferences" || e.newValue == null) return;
  try {
    const next = parsePreferences(JSON.parse(e.newValue));
    if (JSON.stringify(next) === JSON.stringify(preferences)) return;
    preferences = next;
    applyPreferences();
  } catch { /* malformed stored value: keep current settings */ }
});
applyPreferences();
