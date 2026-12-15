/**
 * Dec 2026 modern-standards sign-off audit for generated apps.
 *
 * Non-erroring is not complete. Before the build gate signs off, a generated
 * web app must also look and behave like current software: valid document
 * shell, semantic + accessible markup, responsive layout, visible focus,
 * reduced-motion and color-scheme support, secure links/resources, and no
 * legacy JS patterns (var/eval/document.write/alert/sync XHR/unsafe
 * interpolated innerHTML/unhandled fetch). Pure and static: same files in,
 * same verdict out, so the gate, ws_check, and tests all agree.
 */

export interface ModernFinding { id: string; path?: string; message: string; fix: string }
export interface ModernCheck { id: string; label: string; ok: boolean }
export interface ModernAudit {
  applicable: boolean;
  entry: string | null;
  passed: number;
  total: number;
  score: number; // 0-100 over applicable checks
  checks: ModernCheck[];
  findings: ModernFinding[]; // blocking
  advisories: ModernFinding[]; // polish; reported, not blocking
}

const HTML = /\.html?$/i;
const CSS = /\.css$/i;
const JS = /\.(?:m?js|tsx?|jsx)$/i;
const TEST = /(?:^|\/)(?:tests?|__tests__)\/|\.test\.[^.]+$/i;

export function modernAudit(files: Map<string, string | null>): ModernAudit {
  const paths = [...files.keys()].filter((p) => !TEST.test(p));
  const htmlPaths = paths.filter((p) => HTML.test(p));
  const entry = htmlPaths.find((p) => /(^|\/)index\.html?$/i.test(p)) ?? htmlPaths[0] ?? null;
  if (!entry || files.get(entry) == null) {
    return { applicable: false, entry, passed: 0, total: 0, score: 100, checks: [], findings: [], advisories: [] };
  }
  const checks: ModernCheck[] = [];
  const findings: ModernFinding[] = [];
  const advisories: ModernFinding[] = [];
  const check = (id: string, label: string, ok: boolean, finding?: Omit<ModernFinding, "id">, advisory = false) => {
    checks.push({ id, label, ok });
    if (!ok && finding) (advisory ? advisories : findings).push({ id, ...finding });
  };

  const html = files.get(entry)!;
  const allHtml = htmlPaths.map((p) => files.get(p) ?? "").join("\n");
  const css = paths.filter((p) => CSS.test(p)).map((p) => files.get(p) ?? "").join("\n")
    + [...allHtml.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  const jsFiles = paths.filter((p) => JS.test(p) && files.get(p) != null);
  const inlineJs = [...allHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
  const js = jsFiles.map((p) => files.get(p)!).join("\n") + "\n" + inlineJs;
  const interactive = /<(?:button|input|select|textarea|form|a)\b/i.test(allHtml) || /addEventListener|fetch\s*\(/.test(js);

  // --- Document shell ---
  check("doctype", "HTML5 doctype", /^\s*<!doctype html>/i.test(html),
    { path: entry, message: "missing <!doctype html>", fix: "Start the document with <!doctype html>." });
  check("lang", "document language", /<html[^>]*\blang=["'][a-z]{2}/i.test(html),
    { path: entry, message: "<html> has no lang attribute", fix: 'Add lang="en" (or the app language) to <html>.' });
  check("charset", "UTF-8 charset", /<meta[^>]*charset=["']?utf-8/i.test(html),
    { path: entry, message: "no UTF-8 charset meta", fix: 'Add <meta charset="utf-8"> first in <head>.' });
  check("viewport", "responsive viewport", /<meta[^>]*name=["']viewport["'][^>]*width=device-width/i.test(html),
    { path: entry, message: "no responsive viewport meta", fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.' });
  check("title", "document title", /<title>[^<]{2,}<\/title>/i.test(html),
    { path: entry, message: "missing or empty <title>", fix: "Give the app a real <title>." });
  check("description", "meta description", /<meta[^>]*name=["']description["'][^>]*content=["'][^"']{10,}/i.test(html),
    { path: entry, message: "no meta description", fix: 'Add <meta name="description" content="…"> describing the app.' }, true);
  check("theme-color", "theme-color", /<meta[^>]*name=["']theme-color["']/i.test(html),
    { path: entry, message: "no theme-color meta", fix: 'Add <meta name="theme-color" content="#…"> matching the app chrome.' }, true);
  check("favicon", "favicon", /<link[^>]*rel=["'][^"']*icon/i.test(html),
    { path: entry, message: "no favicon link", fix: "Add a favicon (inline SVG data URI is fine)." }, true);

  // --- Semantics & accessibility ---
  check("landmarks", "semantic landmarks", /<main\b/i.test(allHtml) && /<(?:header|nav|footer)\b/i.test(allHtml),
    { path: entry, message: "no semantic landmarks (<main> plus header/nav/footer)", fix: "Structure the page with <header>/<nav>, <main>, and <footer> instead of div soup." });
  check("h1", "single top heading", (allHtml.match(/<h1\b/gi) ?? []).length >= 1,
    { path: entry, message: "no <h1>", fix: "Add one <h1> naming the app/view; nest h2/h3 below it." });
  const imgs = [...allHtml.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  check("img-alt", "image alt text", imgs.every((t) => /\balt=["'][^"']*["']/i.test(t)),
    { path: entry, message: `${imgs.filter((t) => !/\balt=/i.test(t)).length} <img> without alt`, fix: 'Give every <img> meaningful alt text (alt="" only if purely decorative).' });
  const inputs = [...allHtml.matchAll(/<(?:input|select|textarea)\b[^>]*>/gi)].map((m) => m[0])
    .filter((t) => !/type=["'](?:hidden|submit|button)["']/i.test(t));
  const labelled = (t: string) => /\baria-label(ledby)?=/i.test(t)
    || (/\bid=["']([^"']+)["']/i.test(t) && new RegExp(`<label[^>]*for=["']${t.match(/\bid=["']([^"']+)["']/i)![1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`, "i").test(allHtml));
  check("labels", "labelled form controls", inputs.every(labelled),
    { path: entry, message: `${inputs.filter((t) => !labelled(t)).length} form control(s) without a label`, fix: "Pair every input/select/textarea with <label for> or aria-label; placeholder is not a label." });
  const buttons = [...allHtml.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)];
  check("button-names", "accessible button names",
    buttons.every((m) => /\baria-label=/i.test(m[1]) || m[2].replace(/<[^>]+>/g, "").trim().length > 0),
    { path: entry, message: "icon/empty <button> without an accessible name", fix: "Add visible text or aria-label to every button." });
  check("no-inline-handlers", "no inline event handlers", !/\son(?:click|change|input|submit|load|error|mouseover|keydown)=/i.test(allHtml),
    { path: entry, message: "inline on* event handler attributes", fix: "Bind events with addEventListener in a module script." });
  check("no-js-urls", "no javascript: URLs", !/(?:href|src)=["']\s*javascript:/i.test(allHtml),
    { path: entry, message: "javascript: URL in markup", fix: "Use a real <button> with an event listener." });

  // --- Security / loading hygiene ---
  check("https-resources", "HTTPS external resources", !/(?:src|href)=["']http:\/\//i.test(allHtml),
    { path: entry, message: "external resource loaded over http://", fix: "Load every external resource over https://." });
  const blankLinks = [...allHtml.matchAll(/<a\b[^>]*target=["']_blank["'][^>]*>/gi)].map((m) => m[0]);
  check("noopener", "rel=noopener on _blank links", blankLinks.every((t) => /rel=["'][^"']*noopener/i.test(t)),
    { path: entry, message: 'target="_blank" link without rel="noopener"', fix: 'Add rel="noopener noreferrer" to target="_blank" links.' });
  const extScripts = [...allHtml.matchAll(/<script\b[^>]*\bsrc=[^>]*>/gi)].map((m) => m[0]);
  check("nonblocking-scripts", "non-blocking scripts", extScripts.every((t) => /\btype=["']module["']|\b(?:defer|async)\b/i.test(t)),
    { path: entry, message: "parser-blocking external <script>", fix: 'Use <script type="module"> (deferred by default) or add defer.' });

  // --- Look & feel ---
  check("styled", "designed styling present", css.trim().length >= 200,
    { path: entry, message: "no real stylesheet — unstyled/default browser look", fix: "Add a designed stylesheet (layout, type scale, spacing, color system); Dec 2026 apps do not ship browser-default styling." });
  check("responsive-css", "responsive layout CSS", /@media|@container|clamp\(|min\(|max\(|auto-fit|auto-fill/i.test(css),
    { message: "CSS has no responsive mechanism (@media/@container/fluid clamp/auto-fit)", fix: "Make layout fluid and add breakpoints so phone, tablet, and desktop all look designed." });
  check("focus-visible", "visible keyboard focus", /:focus-visible|:focus\b/.test(css),
    { message: "no :focus-visible styling", fix: "Style :focus-visible with a clear outline so keyboard users can see focus." });
  const animated = /transition|animation|@keyframes/i.test(css);
  check("reduced-motion", "prefers-reduced-motion", !animated || /prefers-reduced-motion/i.test(css),
    { message: "animations/transitions without prefers-reduced-motion support", fix: "Gate motion behind @media (prefers-reduced-motion: no-preference) or disable it under reduce." });
  check("color-scheme", "dark/light color scheme", /prefers-color-scheme|color-scheme\s*:/i.test(css) || /<meta[^>]*name=["']color-scheme["']/i.test(html),
    { message: "no color-scheme / dark-mode support", fix: "Declare color-scheme and support prefers-color-scheme: dark (or a deliberate single scheme via color-scheme)." });
  const fixedWide = [...css.matchAll(/(?<![-\w])width\s*:\s*(\d{3,})px/gi)].filter((m) => Number(m[1]) > 480);
  check("no-fixed-wide", "no fixed wide layout", fixedWide.length === 0,
    { message: `fixed width:${fixedWide[0]?.[1]}px layout will overflow small screens`, fix: "Use width:100% with max-width and fluid units instead of fixed pixel widths." });
  check("box-sizing", "border-box sizing", /box-sizing\s*:\s*border-box/i.test(css),
    { message: "no box-sizing: border-box reset", fix: "Add *,*::before,*::after{box-sizing:border-box}." }, true);

  // --- Code quality ---
  const legacy: Array<[string, string, RegExp, string]> = [
    ["no-var", "no var declarations", /(?:^|[;{\n])\s*var\s+[A-Za-z_$]/, "Use const/let."],
    ["no-eval", "no eval/Function constructor", /\beval\s*\(|new\s+Function\s*\(/, "Remove eval; parse data or dispatch explicitly."],
    ["no-document-write", "no document.write", /document\.write\s*\(/, "Build DOM with createElement/textContent or templates."],
    ["no-alert", "no alert/confirm/prompt", /\b(?:alert|confirm|prompt)\s*\(/, "Use in-app dialogs/toasts with proper focus handling."],
    ["no-sync-xhr", "no synchronous XHR", /XMLHttpRequest[\s\S]{0,200}?\.open\([^)]*,\s*false\s*\)/, "Use fetch with async/await."],
    ["safe-innerhtml", "no interpolated innerHTML", /\.innerHTML\s*\+?=\s*`[^`]*\$\{/, "Interpolated innerHTML is an XSS hole; use textContent, DOM building, or escape values."],
    ["no-console-log", "no leftover console.log", /console\.(?:log|debug)\s*\(/, "Remove debug logging before sign-off (console.error/warn for real failures is fine)."],
  ];
  for (const [id, label, re, fix] of legacy) {
    const hit = jsFiles.find((p) => re.test(files.get(p)!)) ?? (re.test(inlineJs) ? entry : undefined);
    check(id, label, !hit, { path: hit, message: `${label} violated`, fix });
  }
  const fetchFiles = jsFiles.filter((p) => /\bfetch\s*\(/.test(files.get(p)!));
  const unhandled = fetchFiles.filter((p) => !/\.catch\s*\(|catch\s*(?:\(|\{)/.test(files.get(p)!));
  check("fetch-errors", "fetch error handling", unhandled.length === 0,
    { path: unhandled[0], message: "fetch() without error handling", fix: "Wrap fetch in try/catch (or .catch), check response.ok, and show the user an error state with retry." });
  if (interactive) {
    check("ux-states", "loading/empty/error states",
      !/\bfetch\s*\(/.test(js) || /(?:loading|spinner|skeleton|error|retry|empty|no results|nothing)/i.test(allHtml + js),
      { message: "async UI with no loading/error/empty state", fix: "Show loading, empty, and error-with-retry states; a blank or frozen screen is not a finished app." });
  }

  const passed = checks.filter((c) => c.ok).length;
  return {
    applicable: true, entry, passed, total: checks.length,
    score: checks.length ? Math.round((passed / checks.length) * 100) : 100,
    checks, findings, advisories,
  };
}

/** Gate message body: checklist verdict + every blocking fix, in one round. */
export function modernGateMessage(audit: ModernAudit): string {
  const lines = [
    `[modern gate] Dec 2026 sign-off checklist: ${audit.passed}/${audit.total} passed (${audit.score}%). Non-erroring is not complete — do not sign off until every item below is fixed.`,
    ...audit.findings.map((f) => `- [${f.id}]${f.path ? ` ${f.path}:` : ""} ${f.message}. ${f.fix}`),
  ];
  if (audit.advisories.length) {
    lines.push(`Polish advisories (fix in the same pass):`, ...audit.advisories.map((f) => `- [${f.id}] ${f.message}. ${f.fix}`));
  }
  lines.push("Also confirm the app has every feature the user asked for, works by keyboard, and looks designed at phone and desktop widths. Then rerun app_debug and app_test {all: true}; answer only when the checklist passes.");
  return lines.join("\n");
}
