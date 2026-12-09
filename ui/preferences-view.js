const preferenceFields = $("#preference-fields");
for (const [key, rule] of Object.entries(PREFERENCES)) {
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
    persistPreferences();
    applyPreferences();
  });
  row.append(copy, input);
  (rule.group === "source" ? $("#source-preference-fields") : rule.group === "editor" ? $("#editor-preference-fields") : preferenceFields).append(row);
}
function persistPreferences() {
  const saved = store.set("preferences", preferences);
  $("#preference-status").textContent = saved ? "Saved on this device." : "Not saved: browser storage is unavailable. Changes apply until reload.";
  $("#source-preference-status").textContent = $("#preference-status").textContent;
}
function applyPreferences() {
  globalThis.improvementSettings?.();
  for (const key of Object.keys(PREFERENCES)) {
    const input = $(`#pref-${key}`);
    if (input.type === "checkbox") input.checked = preferences[key];
    else input.value = preferences[key];
  }
  document.documentElement.dataset.readingWidth = preferences.width;
  document.documentElement.dataset.editorTheme = preferences.editorTheme;
  for (const [key, name] of Object.entries({editorBackground: 'background', editorText: 'text', editorKeyword: 'keyword', editorString: 'string', editorNumber: 'number', editorComment: 'comment', editorFunction: 'function'})) {
    document.documentElement.style.setProperty('--editor-custom-' + name, preferences[key]);
    $(`#pref-${key}`).disabled = preferences.editorTheme !== 'custom';
  }
  $("#cinput").spellcheck = preferences.spellcheck;
  if (!preferences.drafts) store.del("draft");
  $("#send-hint").textContent = preferences.send === "enter" ? "Enter to send · Shift + Enter for a new line" : "Ctrl / ⌘ + Enter to send";
  for (const article of $$("#thread > article[data-i]")) {
    article.querySelector(".message-time")?.remove();
    const message = conv.messages[Number(article.dataset.i)];
    if (message) appendMessageTime(article, message);
  }
}
$("#reset-preferences").addEventListener("click", () => {
  preferences = parsePreferences(null);
  persistPreferences();
  applyPreferences();
});
applyPreferences();
