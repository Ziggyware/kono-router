// The schema owns defaults, validation and settings controls.
const PREFERENCES = Object.freeze({
  send: { label: "Send message", choices: { enter: "Enter", modifier: "Ctrl / ⌘ + Enter" }, default: "enter" },
  drafts: { label: "Save drafts on this device", hint: "Turning off removes the saved draft, not the text in the composer.", default: true },
  scroll: { label: "Follow incoming answers", hint: "Only follows while you are near the end of the conversation.", default: true },
  timestamps: { label: "Show message times", hint: "For messages created after this update.", default: false },
  spellcheck: { label: "Check spelling", default: true },
  width: { label: "Reading width", choices: { narrow: "Narrow", normal: "Standard", wide: "Wide" }, default: "normal" },
  comparison: { label: "Models per comparison", choices: { 2: "2 models", 3: "3 models", 4: "4 models" }, default: "3" },
  editorTheme: { group: "editor", label: "Editor color scheme", hint: "Visual Studio follows the app’s light or dark theme. Custom uses the colors below.", choices: { vscode: "Visual Studio", custom: "Custom", classic: "App colors" }, default: "vscode" },
  editorBackground: { group: "editor", label: "Background", color: true, default: "#1e1e1e" },
  editorText: { group: "editor", label: "Text", color: true, default: "#d4d4d4" },
  editorKeyword: { group: "editor", label: "Keywords", color: true, default: "#c586c0" },
  editorString: { group: "editor", label: "Strings", color: true, default: "#ce9178" },
  editorNumber: { group: "editor", label: "Numbers", color: true, default: "#b5cea8" },
  editorComment: { group: "editor", label: "Comments", color: true, default: "#6a9955" },
  editorFunction: { group: "editor", label: "Functions and types", color: true, default: "#dcdcaa" },
  improve: { group: "source", label: "Continuous source boosting", hint: "Automatically boosts the configured file, folder or workspace with bounded, statically checked changes. Uses model requests. Never replaces unsaved edits. Off by default.", default: false },
  improveInterval: { group: "source", label: "Idle interval (seconds)", hint: "At most three attempts per file before explicit Resume. Hidden tabs and closed workspaces do not start runs.", default: 120, min: 30, max: 3600 },
  timeout: { label: "Request timeout (seconds)", hint: "Includes streaming. Stop remains available at any time.", default: 120, min: 10, max: 300 },
});
function parsePreferences(input) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return Object.fromEntries(Object.entries(PREFERENCES).map(([key, rule]) => {
    const value = Object.hasOwn(source, key) ? source[key] : undefined;
    const valid = rule.color ? typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) : rule.choices ? typeof value === "string" && Object.hasOwn(rule.choices, value)
      : typeof rule.default === "boolean" ? typeof value === "boolean"
      : typeof value === "number" && Number.isInteger(value) && value >= rule.min && value <= rule.max;
    return [key, valid ? value : rule.default];
  }));
}
function messageCreated(message) {
  const value = message?._m?.created;
  return Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : null;
}
function appendMessageTime(el, message) {
  const created = messageCreated(message);
  if (!preferences.timestamps || created === null) return;
  const time = document.createElement("time");
  const date = new Date(created);
  time.className = "message-time";
  time.dateTime = date.toISOString();
  time.textContent = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  el.append(time);
}
