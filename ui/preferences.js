// The schema owns defaults, validation and settings controls.

// Editor token customization: global element colors + per-language overrides
// (HTML/XML/CSS/JSON/C#/JS/TS). Applied only inside #wsp-ed as
// --editor-tok-* variables; never on :root, so they cannot recolor the UI.
const KONO_EDITOR_TOKENS = (() => {
  const G = [
    ["Keyword","keywords","#569cd6"],["String","strings","#d69d85"],["Number","numbers","#b5cea8"],
    ["Comment","comments","#57a64a"],["Function","functions","#dcdcaa"],["Type","types","#4ec9b0"],
    ["Tag","tags / selectors","#569cd6"],["Attribute","attributes / properties","#9cdcfe"],
    ["Literal","literals / hex colors","#569cd6"],["Decorator","decorators / attributes","#dcdcaa"],
    ["Doctype","doctype / declarations","#808080"],["Key","JSON keys","#9cdcfe"],
    ["Bool","booleans","#569cd6"],["Null","null","#569cd6"],["Preprocessor","preprocessor","#c586c0"],
  ];
  const LANGS = {
    Html: [["Tag","#569cd6"],["Attribute","#9cdcfe"],["String","#d69d85"],["Comment","#57a64a"],["Doctype","#808080"]],
    Xml: [["Tag","#569cd6"],["Attribute","#9cdcfe"],["String","#d69d85"],["Comment","#57a64a"],["Doctype","#808080"]],
    Css: [["Tag","#d7ba7d"],["Attribute","#9cdcfe"],["String","#d69d85"],["Number","#b5cea8"],["Literal","#ce9178"],["Comment","#57a64a"]],
    Json: [["Key","#9cdcfe"],["String","#d69d85"],["Number","#b5cea8"],["Bool","#569cd6"],["Null","#569cd6"]],
    Cs: [["Keyword","#569cd6"],["Type","#4ec9b0"],["String","#d69d85"],["Number","#b5cea8"],["Comment","#57a64a"],["Function","#dcdcaa"],["Preprocessor","#c586c0"],["Decorator","#4ec9b0"],["Literal","#569cd6"]],
    Js: [["Keyword","#c586c0"],["Type","#4ec9b0"],["String","#d69d85"],["Number","#b5cea8"],["Comment","#57a64a"],["Function","#dcdcaa"],["Literal","#569cd6"]],
    Ts: [["Keyword","#c586c0"],["Type","#4ec9b0"],["String","#d69d85"],["Number","#b5cea8"],["Comment","#57a64a"],["Function","#dcdcaa"],["Literal","#569cd6"]],
  };
  const out = G.map(([name,label,def]) => ({ key:"editorTok"+name, label:"Token · "+label, css:"--editor-tok-"+name.toLowerCase(), def }));
  for (const [lang,toks] of Object.entries(LANGS))
    for (const [name,def] of toks)
      out.push({ key:"editorTok"+lang+name, label:lang.toUpperCase()+" · "+name.toLowerCase(), css:"--editor-tok-"+lang.toLowerCase()+"-"+name.toLowerCase(), def });
  return out;
})();
globalThis.KONO_EDITOR_TOKENS = KONO_EDITOR_TOKENS;
const PREFERENCES = Object.freeze({
  ...(globalThis.KONO_UI_TIMINGS ?? {}),
  toolOutputChars: { group: "tool-output", label: "Visible tool response characters per call", hint: "0 hides tool request and response bodies (status/errors remain). Integer 0–64000; default 4000. Applies to stored and incoming cards, but cannot reveal text omitted by the server per-call/per-round display budgets. Does not delete saved/exported results or change model history.", default: 4000, min: 0, max: 64000 },
  toolCallsExpanded: { group: "tool-output", label: "Expand tool calls automatically", hint: "Tool calls stay folded under the response that produced them. Turn this on to open the whole list by default. Output may contain private workspace data.", default: false },
  toolOutputExpanded: { group: "tool-output", label: "Expand each tool call automatically", hint: "Open every request/response row inside the tool list instead of one click per call. Off keeps the list to one summary line per call.", default: false },
  deadlineContinuations: { group: "how-it-works", label: "Auto-continue after the answer is cut short", hint: "0 disables. When the server run wall budget ends a reply, automatically continue it text-only in the same message (retained prefix, or a fresh text-only retry when nothing arrived yet). Never replays tool calls. Bounded by the server shared run wall budget (KONO_RUN_WALL_BUDGET_MS).", default: 2, min: 0, max: 10 },
  deadlineWarningSeconds: { label: "Deadline warning threshold (seconds)", hint: "Warn when a server-reported countdown is this close. Display only; does not extend any deadline.", default: 10, min: 1, max: 120 },
  communicationLog: { label: "Show system communication timeline", hint: "Show each turn's work below the answer: tool name, parameters, duration, result, errors, and the model's thinking.", default: true },
  send: { label: "Send message", choices: { enter: "Enter", modifier: "Ctrl / ⌘ + Enter" }, default: "enter" },
  drafts: { label: "Save drafts on this device", hint: "Turning off removes the saved draft, not the text in the composer.", default: true },
  scroll: { label: "Follow incoming answers", hint: "Follows new content only while you are already at the bottom; scrolling up keeps your place.", default: true },
  simplifyChat: { label: "Simplify visible chat text", hint: "Every 10 seconds, visible assistant messages that changed are sent to the AI in one batch and rewritten shorter without losing meaning. Display only — originals, copy, and history are unchanged.", default: true },
  timestamps: { label: "Show message times", hint: "For messages created after this update.", default: false },
  spellcheck: { label: "Check spelling", default: true },
  width: { label: "Reading width", choices: { narrow: "Narrow", normal: "Standard", wide: "Wide" }, default: "normal" },
  comparison: { label: "Models per comparison", choices: { 2: "2 models", 3: "3 models", 4: "4 models" }, default: "3" },
  researchQuality: { group: "research", label: "Research depth", hint: "Standard: answer with the evidence at hand. Deep: cross-check multiple independent sources, read the top pages instead of trusting snippets, verify against the knowledge index (12 passages), and state plainly what could not be verified. Deep raises retrieval budgets and is slower.", choices: { standard: "Standard", deep: "Deep" }, default: "standard" },
  researchCitations: { group: "research", label: "Source links for factual web claims", hint: "Claims sourced from the web carry an inline URL. In Deep mode this is mandatory: unverifiable claims must be labeled as unverified rather than stated as fact.", default: true },
  researchScope: { group: "research", label: "Source preference", hint: "Any relevant source, or prefer primary material — official docs, papers, filings, official blogs — over secondary coverage.", choices: { any: "Any relevant source", primary: "Prefer primary sources" }, default: "any" },
  uiCorner: { group: "appearance", label: "Corner style", hint: "Sharp corners for a utilitarian look, Round for a softer one. Applies to buttons, fields, chips and panels. Saves instantly.", choices: { sharp: "Sharp", standard: "Standard", round: "Round" }, default: "standard" },
  uiDepth: { group: "appearance", label: "Surface depth", hint: "Flat removes drop shadows entirely (brutalist-adjacent). Deep deepens them for a layered, elevated feel. Saves instantly.", choices: { flat: "Flat", standard: "Standard", deep: "Deep" }, default: "standard" },
  uiAccentGlow: { group: "appearance", label: "Accent glow", hint: "Primary actions and the Send button emit a soft glow in the accent color. Display only.", default: false },
  uiGrain: { group: "appearance", label: "Film grain", hint: "A whisper of fixed noise over the whole interface, like print texture. Display only; pointer input is unaffected.", default: false },
  uiTheme: { group: "appearance", label: "Color theme (Environment)", hint: "Visual Studio Dark / Light / Blue reproduce the VS 2019+ environment: tool windows, document tabs, Solution Explorer density and the blue status bar. The other themes are full design languages — typography, density, geometry, shadows and texture change across chat, workspace and settings. Fluent, Atelier, Grotesk, Humanist, Palatino, Cascadia, Rounded and Bahnschrift are typography-led themes using quality system fonts (Segoe UI Variable, Charter, Avenir, Corbel, Palatino, Cascadia Code, SF Rounded, Bahnschrift) with no downloads. Light assortment: Porcelain, Constantia, Candara Meadow, Optima Coast, Franklin Press, Century Sky, Lucida Mist, Arctic Helvetica, Sakura Soft and Ledger Ink, each with its own quality system typeface. Pastel assortment: Matcha & Cream, Cotton Candy, Lavender Mist, Alice Blue, Peach Sorbet and Mint Cream — dark text on pastel surfaces with one bold accent, Inter/DM Sans chat, Instrument/Fraunces/Manrope headings, JetBrains Mono/Fira Code code. Chat output (headings, code tokens, links, lists, tables, status, diffs) colorizes from the active theme. Navy Precision Console is the default. The code editor has its own separate theme (Text Editor) and is never changed by these.", choices: { navy: "Navy · Precision Console (default)", vsDark: "Visual Studio Dark", vsLight: "Visual Studio Light", vsBlue: "Visual Studio Blue", midnight: "Midnight · Nebula Glass", ocean: "Ocean · Abyssal Current", violet: "Violet · Ultraviolet Lab", forest: "Forest · Canopy", ember: "Ember · Forge", rose: "Rose · Velvet Noir", slate: "Slate · Swiss Editorial", graphite: "Graphite · Brutalist Mono", contrast: "Contrast · Signal Max", solar: "Solar · Desert Editorial (light)", paper: "Paper · Newsprint (light)", fluent: "Fluent · Cascade Variable", atelier: "Atelier · Charter Serif (light)", grotesk: "Grotesk · Avenir", humanist: "Humanist · Corbel", palatino: "Palatino · Book (light)", cascadia: "Cascadia · Code Mono", rounded: "Rounded · SF Soft", bahnschrift: "Bahnschrift · DIN Industrial", porcelain: "Porcelain · Segoe Variable (light)", constantia: "Constantia · Book Serif (light)", candara: "Candara Meadow (light)", optima: "Optima Coast (light)", franklin: "Franklin Press (light)", century: "Century Sky (light)", lucida: "Lucida Mist (light)", arctic: "Arctic Helvetica (light)", sakura: "Sakura Soft (light)", ledger: "Ledger Ink (light)", matcha: "Matcha & Cream (pastel)", cottonCandy: "Cotton Candy (pastel)", lavenderMist: "Lavender Mist (pastel)", aliceBlue: "Alice Blue (pastel)", peachSorbet: "Peach Sorbet (pastel)", mintCream: "Mint Cream (pastel)" }, default: "navy" },
  uiPalette: { group: "appearance", label: "Interface colors", hint: "Custom overrides interface colors independently of the editor. Custom combinations may reduce contrast.", choices: { default: "Theme defaults", custom: "Custom" }, default: "default" },
  uiBackground: { group: "appearance", label: "Page background", color: true, default: "#1b2027" },
  uiSurface: { group: "appearance", label: "Panels and cards", color: true, default: "#232a34" },
  uiSurfaceAlt: { group: "appearance", label: "Alternate surfaces", color: true, default: "#2d3642" },
  uiText: { group: "appearance", label: "Text", color: true, default: "#eef2f7" },
  uiMuted: { group: "appearance", label: "Muted text", color: true, default: "#a8b7ca" },
  uiBorder: { group: "appearance", label: "Borders", color: true, default: "#465567" },
  uiAccent: { group: "appearance", label: "Accent", color: true, default: "#8bd4c7" },
  uiFont: { group: "appearance", label: "Interface font", choices: { system: "System sans", humanist: "Humanist sans", serif: "Serif" }, default: "system" },
  uiMonoFont: { group: "appearance", label: "Code and data font", choices: { system: "System monospace", classic: "Classic monospace" }, default: "system" },
  uiFocusWidth: { group: "appearance", label: "Keyboard focus outline (px)", hint: "Focus indicators remain visible; choose colors with good contrast.", default: 2, min: 2, max: 6 },
  uiFocusCustom: { group: "appearance", label: "Use custom keyboard focus color", default: false },
  uiFocusColor: { group: "appearance", label: "Keyboard focus color", color: true, default: "#8bd4c7" },
  uiSuccess: { group: "appearance", label: "Success status", color: true, default: "#8ed3a6" },
  uiWarning: { group: "appearance", label: "Warning status", color: true, default: "#edc27a" },
  uiError: { group: "appearance", label: "Error status", color: true, default: "#ffacb5" },
  componentNavCustom: { group: "components", label: "Customize header and navigation", hint: "Component colors apply independently and do not change the editor or sandboxed preview.", default: false },
  componentNavBg: { group: "components", label: "Header and navigation background", color: true, default: "#1b2027" },
  componentNavText: { group: "components", label: "Header and navigation text", color: true, default: "#eef2f7" },
  componentUserCustom: { group: "components", label: "Customize your messages", default: false },
  componentUserBg: { group: "components", label: "Your message background", color: true, default: "#2d3642" },
  componentUserText: { group: "components", label: "Your message text", color: true, default: "#eef2f7" },
  componentAssistantCustom: { group: "components", label: "Customize assistant messages", default: false },
  componentAssistantBg: { group: "components", label: "Assistant message background", color: true, default: "#232a34" },
  componentAssistantText: { group: "components", label: "Assistant message text", color: true, default: "#eef2f7" },
  componentComposerCustom: { group: "components", label: "Customize message input", default: false },
  componentComposerBg: { group: "components", label: "Message input background", color: true, default: "#232a34" },
  componentComposerText: { group: "components", label: "Message input text", color: true, default: "#eef2f7" },
  componentWorkspaceCustom: { group: "components", label: "Customize file tree and console", default: false },
  componentWorkspaceBg: { group: "components", label: "File tree and console background", color: true, default: "#232a34" },
  componentWorkspaceText: { group: "components", label: "File tree and console text", color: true, default: "#eef2f7" },
  chatFontSize: { group: "components", label: "Chat message text size (px)", default: 14, min: 12, max: 26 },
  chatLineHeight: { group: "components", label: "Chat message line height (%)", default: 175, min: 120, max: 220 },
  chatMessageGap: { group: "components", label: "Space between messages (px)", default: 18, min: 4, max: 48 },
  composerRadius: { group: "components", label: "Message input corner radius (px)", default: 16, min: 0, max: 32 },
  workspaceTreeFont: { group: "components", label: "File tree text size (px)", default: 12, min: 10, max: 22 },
  workspaceTreeRow: { group: "components", label: "File tree row height (px)", hint: "Touch layouts keep at least 36 px targets.", default: 22, min: 20, max: 48 },
  workspaceConsoleFont: { group: "components", label: "Workspace console text size (px)", default: 12, min: 10, max: 22 },
  refactorReviewers: { group: "editor", label: "Parallel refactor reviewers", hint: "Read-only specialist lanes staged in a review plan. Sending it can incur model usage. One coordinator applies changes after review.", choices: { 2: "2 · correctness + structure", 3: "3 · include test strategy" }, default: "3" },
  editorTheme: { group: "editor", label: "Color scheme (Fonts and Colors · Text Editor)", hint: "Visual Studio Dark / Light / Blue use the VS 2019+ editor palette (blue keywords, teal types, green comments). Every palette is editor-only: it never recolors the interface, and interface themes never recolor the editor. Custom uses the colors below.", choices: { vscodeDark: "Visual Studio Dark", vscodeLight: "Visual Studio Light", vsBlue: "Visual Studio Blue", dracula: "Dracula", monokai: "Monokai", nord: "Nord", oneDark: "One Dark", nightOwl: "Night Owl", catppuccin: "Catppuccin Mocha", gruvbox: "Gruvbox Dark", ayu: "Ayu Mirage", solarizedDark: "Solarized Dark", solarizedLight: "Solarized Light", githubDark: "GitHub Dark", githubLight: "GitHub Light", aurora: "Aurora · midnight teal", tokyo: "Tokyo · violet night", graphite: "Graphite · neutral dark", paper: "Paper · warm light", custom: "Custom", classic: "Classic navy" }, default: "vscodeDark" },
  editorMinimap: { group: "editor", label: "Show minimap (scrollbar overview)", hint: "Visual Studio-style code overview at the right edge of the editor: click or drag to scroll. Hidden on narrow screens.", default: true },
  editorStickyScope: { group: "editor", label: "Top scope display (sticky headers)", hint: "Pins the enclosing scope headers at the top of the editor while scrolling. All shows every enclosing scope, Innermost only the closest one, Off hides the display.", choices: { all: "All enclosing scopes", innermost: "Innermost scope only", off: "Off" }, default: "all" },
  editorStickyScopeMax: { group: "editor", label: "Top scope display · maximum lines", hint: "Most scope header lines pinned at the top of the editor (innermost ones win).", default: 4, min: 1, max: 8 },
  editorBackground: { group: "editor", label: "Background", color: true, default: "#1e1e1e" },
  editorText: { group: "editor", label: "Text", color: true, default: "#d4d4d4" },
  editorKeyword: { group: "editor", label: "Keywords", color: true, default: "#c586c0" },
  editorString: { group: "editor", label: "Strings", color: true, default: "#ce9178" },
  editorNumber: { group: "editor", label: "Numbers", color: true, default: "#b5cea8" },
  editorComment: { group: "editor", label: "Comments", color: true, default: "#6a9955" },
  editorFunction: { group: "editor", label: "Functions and types", color: true, default: "#dcdcaa" },
  editorTokenCustom: { group: "editor", label: "Customize token colors (all languages)", hint: "Overrides element colors in the code editor only — global tokens plus per-language HTML, XML, CSS, JSON, C#, JS and TS colors below. Never affects the interface. Off uses the color scheme above.", default: false },
  ...Object.fromEntries(KONO_EDITOR_TOKENS.map((t) => [t.key, { group: "editor", label: t.label, color: true, default: t.def }])),
  editorFontSize: { group: "editor", label: "Editor font size (px)", default: 12, min: 10, max: 28 },
  editorLineHeight: { group: "editor", label: "Editor line height (%)", default: 155, min: 110, max: 220 },
  editorTabSize: { group: "editor", label: "Displayed tab width", default: 2, min: 1, max: 8 },
  editorFontFamily: { group: "editor", label: "Editor font family", hint: "Independent of the interface code font.", choices: { system: "System monospace", classic: "Classic monospace" }, default: "system" },
  editorAutosaveSeconds: { group: "editor", label: "Autosave after idle (seconds, 0 = off)", hint: "Saves the open file after this much typing idle. Never autosaves a file that changed on the server (stale) — that still needs your explicit overwrite/revert choice.", default: 0, min: 0, max: 300 },
  editorTrimTrailingWhitespace: { group: "editor", label: "Trim trailing whitespace on save", hint: "Markdown files are exempt (trailing double-space is a line break). A workspace .editorconfig trim_trailing_whitespace=true always applies.", default: false },
  editorInsertFinalNewline: { group: "editor", label: "Insert final newline on save", hint: "A workspace .editorconfig insert_final_newline=true always applies.", default: false },
  editorAutoPairs: { group: "editor", label: "Automatic bracket pairs", hint: "Symbol toolbar still inserts pairs when this is off.", default: true },
  editorAutoIndent: { group: "editor", label: "Automatic indentation on Enter", default: true },
  editorAdornments: { group: "editor", label: "Editor adornments (caret line, bracket matching, word occurrences)", default: true },
  editorIndentGuides: { group: "editor", label: "Indent guides", default: true },
  editorRules: { group: "editor", label: "Editor rules (trailing whitespace, long lines, TODO markers)", hint: "Findings show as underlines in the editor and in the status readout.", default: true },
  editorPopupWidth: { group: "editor", label: "Suggestion popup width (px)", default: 330, min: 200, max: 600 },
  editorSuggestionCount: { group: "editor", label: "Suggestions loaded per page", hint: "Scroll or use arrow keys to load additional suggestions.", default: 40, min: 5, max: 40 },
  editorSuggestionDelay: { group: "editor", label: "Suggestion delay (ms)", hint: "Delay after typing; lower values may increase CPU use.", default: 80, min: 0, max: 1000 },
  editorChromeCustom: { group: "editor", label: "Use custom editor component colors", default: false },
  editorChromeBackground: { group: "editor", label: "Editor toolbar and inspector background", color: true, default: "#232a34" },
  editorChromeText: { group: "editor", label: "Editor toolbar and inspector text", color: true, default: "#eef2f7" },
  editorChromeBorder: { group: "editor", label: "Editor component borders", color: true, default: "#465567" },
  editorPopupBackground: { group: "editor", label: "Suggestion popup background", color: true, default: "#232a34" },
  editorPopupText: { group: "editor", label: "Suggestion popup text", color: true, default: "#eef2f7" },
  editorPopupSelection: { group: "editor", label: "Suggestion selection background", color: true, default: "#365b5b" },
  editorPopupCustom: { group: "editor", label: "Use custom suggestion colors", default: false },
  improve: { group: "source", label: "Continuous source boosting", hint: "Automatically boosts the configured file, folder or workspace with bounded, statically checked changes. Uses model requests. Never replaces unsaved edits. Off by default.", default: false },
  improveInterval: { group: "source", label: "Idle interval (seconds)", hint: "At most three attempts per file before explicit Resume. Hidden tabs and closed workspaces do not start runs.", default: 120, min: 30, max: 3600 },
  // Chat streams use a fixed 180s silence guard and other requests share
  // the server's 1800s wall budget — neither is a setting anymore. The two
  // keys below were deleted (timeout, chatIdleTimeout); old stored values
  // are dropped by parsePreferences because the schema no longer lists them.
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
  // User messages: time rides in the meta row below the text rectangle,
  // before the character count; copy stays far right.
  const meta = el.querySelector?.(":scope > .u-meta");
  if (meta) meta.prepend(time);
  else el.append(time);
}

globalThis.konoTiming = (name) => preferences[name] ?? PREFERENCES[name]?.default;
// Settings export/import: schema-validated both ways, unknown keys are
// reported (not silently kept), values outside the schema fall back to
// defaults exactly like a stored-preferences load.
function serializePreferences(prefs, now = Date.now()) {
  return JSON.stringify({ app: "kono-router", kind: "preferences", version: 1,
    exportedAt: new Date(now).toISOString(), preferences: parsePreferences(prefs) }, null, 2) + "\n";
}
function parseImportedPreferences(text) {
  let data;
  try { data = JSON.parse(String(text)); } catch { return { ok: false, error: "not valid JSON" }; }
  const raw = data && typeof data === "object" && !Array.isArray(data)
    ? (data.preferences && typeof data.preferences === "object" ? data.preferences : data) : null;
  if (!raw || Array.isArray(raw)) return { ok: false, error: "no preferences object found" };
  const keys = Object.keys(raw);
  const accepted = keys.filter((k) => Object.hasOwn(PREFERENCES, k));
  if (!accepted.length) return { ok: false, error: "no recognized preference keys" };
  return { ok: true, preferences: parsePreferences(raw), accepted: accepted.length,
    ignored: keys.filter((k) => !Object.hasOwn(PREFERENCES, k)) };
}
globalThis.serializePreferences = serializePreferences;
globalThis.parseImportedPreferences = parseImportedPreferences;
