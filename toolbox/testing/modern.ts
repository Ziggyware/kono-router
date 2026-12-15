/**
 * Dec 2026 modern + production-grade sign-off audit for generated apps.
 * Non-erroring is not complete, and complete is not production-grade:
 * before sign-off an app must look/behave like current software AND be
 * operable in production. Research basis: WCAG 2.2 AA; Web Almanac
 * 2025 / Core Web Vitals p75 (LCP <=2.5s, INP <=200ms, CLS <=0.1);
 * OWASP ASVS 5.0 (May 2025); 2025 LLM-code security studies (re-check
 * secrets/sinks every sign-off); production-readiness practice —
 * observability, timeouts/cancellation, retry/backoff, idempotency,
 * offline/degraded states, versioned persistence, Intl formatting.
 * Pure/static: gate, ws_check, and tests agree.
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
  const charsetAt = html.search(/<meta[^>]*charset=["']?utf-8/i);
  check("charset", "UTF-8 charset", charsetAt >= 0 && charsetAt < 1024,
    { path: entry, message: charsetAt < 0 ? "no UTF-8 charset meta" : "charset meta is past the first 1024 bytes, so browsers may ignore it", fix: 'Add <meta charset="utf-8"> first in <head>.' });
  const viewportMeta = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0])
    .find((t) => /\bname=["']viewport["']/i.test(t)) ?? "";
  check("viewport", "responsive viewport", /width\s*=\s*device-width/i.test(viewportMeta),
    { path: entry, message: "no responsive viewport meta", fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.' });
  const maxScale = Number(/maximum-scale\s*=\s*([0-9.]+)/i.exec(viewportMeta)?.[1] ?? NaN);
  check("viewport-zoom", "pinch zoom not disabled",
    !/user-scalable\s*=\s*(?:no|0)/i.test(viewportMeta) && !(maxScale > 0 && maxScale < 2),
    { path: entry, message: "viewport disables pinch zoom (user-scalable=no / maximum-scale<2)", fix: "Remove user-scalable=no and maximum-scale so low-vision users can zoom to 200% (WCAG 1.4.4)." });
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
    { path: entry, message: "no semantic landmarks (<main> plus header/nav/footer)", fix: "Use <header>/<nav>, <main>, <footer> instead of div soup." });
  const h1Count = (html.match(/<h1\b/gi) ?? []).length;
  check("h1", "single top heading", h1Count === 1,
    { path: entry, message: h1Count === 0 ? "no <h1>" : `${h1Count} <h1> elements on the entry page`, fix: "Use exactly one <h1> naming the app/view; nest h2/h3 below it." });
  const imgs = [...allHtml.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  check("img-alt", "image alt text", imgs.every((t) => /\balt\s*=\s*(?:["'][^"']*["']|\{[^}]*\}|[^\s>]+)/i.test(t)
      || /\brole=["'](?:presentation|none)["']/i.test(t) || /\baria-hidden=["']true["']/i.test(t)),
    { path: entry, message: `${imgs.filter((t) => !/\balt=/i.test(t)).length} <img> without alt`, fix: 'Give every <img> meaningful alt text (alt="" only if purely decorative).' });
  const inputs = [...allHtml.matchAll(/<(?:input|select|textarea)\b[^>]*>/gi)].map((m) => m[0])
    .filter((t) => !/type=["'](?:hidden|submit|button)["']/i.test(t));
  const labelRanges = [...allHtml.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/gi)]
    .map((m) => [m.index!, m.index! + m[0].length] as const);
  const labelled = (t: string) => {
    if (/\baria-label\s*=\s*["'][^"']+["']/i.test(t)) return true;
    const by = /\baria-labelledby\s*=\s*["']([^"']+)["']/i.exec(t)?.[1];
    if (by && by.split(/\s+/).every((id) => new RegExp(`\\bid=["']${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`, "i").test(allHtml))) return true;
    const id = /\bid=["']([^"']+)["']/i.exec(t)?.[1];
    if (id && new RegExp(`<label[^>]*for=["']${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`, "i").test(allHtml)) return true;
    // Wrapping <label>…<input>…</label> is a valid implicit label.
    const at = allHtml.indexOf(t);
    return at >= 0 && labelRanges.some(([a, b]) => at > a && at < b);
  };
  check("labels", "labelled form controls", inputs.every(labelled),
    { path: entry, message: `${inputs.filter((t) => !labelled(t)).length} form control(s) without a label`, fix: "Pair controls with <label for> or aria-label." });
  const buttons = [...allHtml.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)];
  const named = (attrs: string, inner: string) =>
    /\baria-label\s*=\s*["'][^"']+["']/i.test(attrs) || /\baria-labelledby\s*=\s*["'][^"']+["']/i.test(attrs)
    || /\btitle\s*=\s*["'][^"']+["']/i.test(attrs)
    || inner.replace(/<[^>]+>/g, "").trim().length > 0
    || /<img\b[^>]*\balt\s*=\s*["'][^"']+["']/i.test(inner)
    || /<svg\b[^>]*\baria-label\s*=\s*["'][^"']+["']/i.test(inner);
  check("button-names", "accessible button names",
    buttons.every((m) => named(m[1], m[2])),
    { path: entry, message: "icon/empty <button> without an accessible name", fix: "Add visible text or aria-label to every button." });
  check("no-inline-handlers", "no inline event handlers", !/\son(?:click|change|input|submit|load|error|mouseover|keydown)=/i.test(allHtml),
    { path: entry, message: "inline on* event handler attributes", fix: "Bind events with addEventListener in a module script." });
  check("no-js-urls", "no javascript: URLs", !/(?:href|src)\s*=\s*["']?\s*(?:javascript:|&#x0*6a;?|&#0*106;?)/i.test(allHtml),
    { path: entry, message: "javascript: URL in markup", fix: "Use a real <button> with an event listener." });

  // --- Security / loading hygiene ---
  check("https-resources", "HTTPS external resources",
    !/(?:src|href|srcset|poster|data)\s*=\s*["'][^"']*\bhttp:\/\//i.test(allHtml)
      && !/url\(\s*["']?http:\/\//i.test(css) && !/@import\s+["']http:\/\//i.test(css),
    { path: entry, message: "external resource loaded over http://", fix: "Load every external resource over https://." });
  const blankLinks = [...allHtml.matchAll(/<a\b[^>]*target=["']_blank["'][^>]*>/gi)].map((m) => m[0]);
  check("noopener", "rel=noopener on _blank links", blankLinks.every((t) => /rel=["'][^"']*noopener/i.test(t)),
    { path: entry, message: 'target="_blank" link without rel="noopener"', fix: 'Add rel="noopener noreferrer" to target="_blank" links.' });
  const extScripts = [...allHtml.matchAll(/<script\b[^>]*\bsrc=[^>]*>/gi)].map((m) => m[0]);
  check("nonblocking-scripts", "non-blocking scripts", extScripts.every((t) => /\btype=["']module["']|\b(?:defer|async)\b/i.test(t)),
    { path: entry, message: "parser-blocking external <script>", fix: 'Use <script type="module"> (deferred by default) or add defer.' });

  // --- Look & feel ---
  check("styled", "designed styling present", css.trim().length >= 200,
    { path: entry, message: "no real stylesheet — browser-default look", fix: "Add a designed stylesheet (layout, type, spacing, color)." });
  check("responsive-css", "responsive layout CSS", /@media|@container|clamp\(|min\(|max\(|auto-fit|auto-fill/i.test(css),
    { message: "CSS has no responsive mechanism (@media/@container/fluid clamp/auto-fit)", fix: "Fluid layout + breakpoints for phone/tablet/desktop." });
  const focusRules = [...css.matchAll(/([^{}]*:focus(?:-visible)?[^{}]*)\{([^{}]*)\}/gi)];
  const focusVisible = focusRules.some((m) =>
    /(?:outline|box-shadow)\s*:\s*(?!none\b|0\b)[^;}]+/i.test(m[2])
    || /(?:background(?:-color)?|border(?:-color)?|color|text-decoration)\s*:\s*[^;}]+/i.test(m[2]));
  check("focus-visible", "visible keyboard focus", focusVisible,
    { message: focusRules.length ? ":focus styling removes the outline without a visible replacement" : "no :focus-visible styling", fix: "Style :focus-visible with a clear outline (never outline:none alone) so keyboard users can see focus." });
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


  // --- WCAG 2.2 AA additions ---
  const positiveTab = [...allHtml.matchAll(/\btabindex=["']([1-9]\d*)["']/gi)];
  check("focus-order", "no positive tabindex", positiveTab.length === 0,
    { path: entry, message: "positive tabindex breaks natural focus order", fix: "Use tabindex=0/-1 and DOM order that matches visual order (WCAG 2.4.3)." });
  const tinyTargets = [...css.matchAll(/(?:button|input|select|textarea|a|\[role=["']button["']\])[^{}]*\{[^{}]*?(?:min-)?height\s*:\s*(\d+(?:\.\d+)?)px/gi)]
    .filter((m) => Number(m[1]) < 24);
  check("target-size", "WCAG 2.2 target size minimum", tinyTargets.length === 0,
    { message: `interactive target height ${tinyTargets[0]?.[1]}px is below the 24px WCAG 2.2 minimum`, fix: "Give controls at least 24x24 CSS px (44px preferred on touch), or enough spacing (WCAG 2.5.8)." });
  const sticky = /position\s*:\s*(?:sticky|fixed)/i.test(css);
  check("focus-not-obscured", "focus not obscured by sticky chrome", !sticky || /scroll-padding|scroll-margin/i.test(css),
    { message: "sticky/fixed chrome can fully obscure keyboard focus", fix: "Add scroll-padding-top/bottom (and scroll-margin on targets) so focused controls clear sticky bars (WCAG 2.4.11)." });
  const identityInputs = inputs.filter((t) => /type=["'](?:email|password|tel)["']|(?:name|id)=["'][^"']*(?:email|password|username|phone|name)/i.test(t));
  check("autocomplete", "autocomplete on identity fields", identityInputs.every((t) => /\bautocomplete=/i.test(t)),
    { path: entry, message: "identity field without autocomplete", fix: "Add autocomplete=email/current-password/new-password/tel/name so password managers and autofill work (WCAG 1.3.5/3.3.8)." });
  const links = [...allHtml.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
  check("link-names", "accessible link names", links.every((m) => named(m[1], m[2])),
    { path: entry, message: "link without an accessible name", fix: "Give every link descriptive text or aria-label; avoid bare icon links." });
  // Duplicate ids are per-document: the same id on two pages is fine.
  const dupIds = htmlPaths.some((p) => {
    const ids = [...(files.get(p) ?? "").matchAll(/\bid=["']([^"']+)["']/gi)].map((m) => m[1]);
    return new Set(ids).size !== ids.length;
  });
  check("unique-ids", "unique element ids", !dupIds,
    { path: entry, message: "duplicate id attributes break labels/ARIA references", fix: "Make every id unique; update label/aria references to match." });
  const headings = [...allHtml.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
  check("heading-order", "heading order", headings.every((h, i) => i === 0 || h <= headings[i - 1] + 1),
    { path: entry, message: "heading levels skip (e.g. h1 then h3)", fix: "Nest headings in order without skipping levels." });

  const roleButtons = [...allHtml.matchAll(/<(\w+)\b([^>]*\brole=["']button["'][^>]*)>/gi)]
    .filter((m) => !/^(?:button|input|a)$/i.test(m[1]));
  check("interactive-roles", "role=button is keyboard reachable",
    roleButtons.every((m) => /\btabindex\s*=\s*["']0["']/i.test(m[2])),
    { path: entry, message: "role=button element without tabindex=0 (mouse-only control)", fix: "Use a real <button>, or add tabindex=0 plus Enter/Space key handling." });
  // Same-rule color/background pairs are statically checkable contrast.
  const lum = (hex: string) => {
    const v = hex.replace("#", "");
    const rgb = v.length === 3 ? [...v].map((c) => parseInt(c + c, 16)) : [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16));
    const f = (c: number) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  };
  let contrastFail = "";
  for (const m of css.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    const fg = /(?:^|;)\s*color\s*:\s*(#[0-9a-f]{3,6})\b/i.exec(m[2])?.[1];
    const bg = /background(?:-color)?\s*:\s*(#[0-9a-f]{3,6})\b/i.exec(m[2])?.[1];
    if (!fg || !bg || fg.length === 5 || bg.length === 5) continue;
    const ratio = (Math.max(lum(fg), lum(bg)) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05);
    const sizePx = Number(/font-size\s*:\s*([0-9.]+)px/i.exec(m[2])?.[1] ?? 0);
    const large = sizePx >= 24 || (sizePx >= 18.66 && /font-weight\s*:\s*(?:bold|[6-9]00)/i.test(m[2]));
    if (ratio < (large ? 3 : 4.5)) { contrastFail = `${m[1].trim().slice(0, 60)} ${fg} on ${bg} is ${ratio.toFixed(2)}:1`; break; }
  }
  check("contrast", "WCAG AA text contrast (same-rule pairs)", !contrastFail,
    { message: `text contrast below WCAG AA: ${contrastFail}`, fix: "Darken/lighten the pair to at least 4.5:1 (3:1 for large text only)." });

  // --- Core Web Vitals proxies (Web Almanac 2025) ---
  check("image-dimensions", "image dimensions prevent CLS", imgs.every((t) => (/\bwidth=/i.test(t) && /\bheight=/i.test(t)) || /aspect-ratio/i.test(css)),
    { path: entry, message: "<img> without width/height (layout shift)", fix: "Set width and height (or CSS aspect-ratio) on every image so layout does not shift (CLS)." });
  const eagerImgs = imgs.filter((t) => !/loading=["']lazy["']/i.test(t) && !/fetchpriority=["']high["']/i.test(t));
  check("image-loading", "image loading priority", imgs.length <= 1 || eagerImgs.length <= 1,
    { path: entry, message: "multiple eager images compete with the LCP image", fix: 'loading="lazy" below-fold images; fetchpriority="high" only for the hero/LCP image.' }, true);
  const jsBytes = jsFiles.reduce((n, p) => n + (files.get(p)?.length ?? 0), 0) + inlineJs.length;
  const cssBytes = css.length;
  check("payload-budget", "JS/CSS payload budget", jsBytes <= 300_000 && cssBytes <= 150_000,
    { message: `payload too large for good INP/LCP (JS ${Math.round(jsBytes / 1024)}KB, CSS ${Math.round(cssBytes / 1024)}KB)`, fix: "Split/lazy-load code, drop unused CSS/JS; keep initial JS under ~300KB and CSS under ~150KB uncompressed." });
  check("font-display", "font-display swap", !/@font-face/i.test(css) || /font-display\s*:\s*(?:swap|optional|fallback)/i.test(css),
    { message: "@font-face without font-display", fix: "Add font-display: swap (or optional) so text is not invisible while fonts load." });

  // --- AI-code security (2025 empirical studies) ---
  const secretRe = /(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'](?![^"']*(?:example|placeholder|changeme|your[-_]|xxxx|dummy|sample|redacted|test[-_]?key))([A-Za-z0-9_\-./+=]{16,})["']/i;
  const knownTokenRe = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/;
  const secretHit = (t: string) => secretRe.test(t) || knownTokenRe.test(t);
  const secretFile = jsFiles.find((p) => secretHit(files.get(p)!)) ?? (secretHit(inlineJs + allHtml) ? entry : undefined);
  check("no-hardcoded-secrets", "no hardcoded secrets", !secretFile,
    { path: secretFile, message: "hardcoded credential-looking literal in client code", fix: "Move secrets server-side; client code must never ship API keys/passwords/tokens." });
  const unsafeSinks: Array<[string, string, RegExp, string]> = [
    ["no-unsafe-html-sinks", "no unsafe HTML sinks", /\.(?:innerHTML|outerHTML)\s*\+?=\s*(?=\S)(?!(?:["'`][^"'`$]*["'`]|DOMPurify\.sanitize\s*\(|escapeHtml\s*\())[^;\n]+|\.insertAdjacentHTML\s*\(\s*["'][^"']+["']\s*,\s*(?=\S)(?!(?:["'`][^"'`$]*["'`]|DOMPurify\.sanitize\s*\())[^)]+|\bdocument\.writeln\s*\(/, "Use textContent/DOM APIs or a vetted sanitizer; never assign variables/concatenations/interpolations into HTML sinks."],
    ["no-token-storage", "no tokens in web storage", /(?:localStorage|sessionStorage)\.setItem\([^)]*(?:token|password|secret)/i, "Keep session tokens in HttpOnly cookies, not localStorage/sessionStorage."],
    ["no-weak-random", "no Math.random for security", /Math\.random\(\)[\s\S]{0,80}?(?:token|password|secret|session|otp|code)/i, "Use crypto.getRandomValues/crypto.randomUUID for tokens and codes."],
  ];
  for (const [id, label, re, fix] of unsafeSinks) {
    const hit = jsFiles.find((p) => re.test(files.get(p)!)) ?? (re.test(inlineJs) ? entry : undefined);
    check(id, label, !hit, { path: hit, message: `${label} violated`, fix });
  }
  const cspMeta = /<meta[^>]*http-equiv=["']content-security-policy["'][^>]*>/i.exec(html)?.[0] ?? "";
  check("csp", "content security policy", Boolean(cspMeta),
    { path: entry, message: "no Content-Security-Policy meta", fix: "Add a CSP meta compatible with the app itself (e.g. default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'self' for a single-file app) or serve the header." }, true);
  check("csp-strict", "CSP without unsafe-eval", !/unsafe-eval/i.test(cspMeta),
    { path: entry, message: "CSP allows 'unsafe-eval', negating most of its XSS value", fix: "Remove 'unsafe-eval' from the CSP (keep 'unsafe-inline' only if the app truly ships inline scripts)." });
  // A CSP that blocks the app's OWN on-load inline script / data: image is a
  // blank black/white page with console security exceptions, not security.
  const cspDirs = new Map<string, string[]>();
  const cspContent = /content="([^"]*)"/i.exec(cspMeta)?.[1] ?? /content='([^']*)'/i.exec(cspMeta)?.[1] ?? "";
  for (const part of cspContent.split(";")) {
    const t = part.trim().split(/\s+/).filter(Boolean);
    if (t.length) cspDirs.set(t[0].toLowerCase(), t.slice(1).map((s) => s.toLowerCase()));
  }
  const effective = (name: string) => cspDirs.get(name) ?? cspDirs.get("default-src") ?? null;
  const inlineScript = /<script(?![^>]*\bsrc=)(?![^>]*type=["'](?:application\/json|text\/(?:plain|template))["'])[^>]*>\s*\S/i.test(allHtml);
  const scriptSrc = effective("script-src");
  check("csp-inline-script", "CSP allows the app's inline on-load scripts",
    !cspMeta || !inlineScript || Boolean(scriptSrc?.some((s) => s === "'unsafe-inline'" || s.startsWith("'sha") || s.startsWith("'nonce-"))),
    { path: entry, message: "CSP blocks the app's own inline <script> (script-src/default-src without 'unsafe-inline', hash or nonce) — on-load scripts throw security exceptions and the page renders blank", fix: "Add 'unsafe-inline' (or a hash/nonce per script) to script-src, or move scripts to external files; verify no CSP exceptions on load." });
  const dataImage = /(?:src|href)\s*=\s*["']data:image\//i.test(allHtml) || /url\(\s*["']?data:image\//i.test(css);
  const imgSrc = effective("img-src");
  check("csp-data-image", "CSP allows data: images the app uses",
    !cspMeta || !dataImage || Boolean(imgSrc?.includes("data:")),
    { path: entry, message: "CSP blocks the app's own data: image/favicon (img-src/default-src without data:)", fix: "Add data: (and blob: if used) to img-src." });
  const inlineStyle = /<style\b[^>]*>\s*\S/i.test(allHtml) || /\sstyle=["'][^"']+/i.test(allHtml);
  const styleSrc = effective("style-src");
  check("csp-inline-style", "CSP allows the app's inline styles",
    !cspMeta || !inlineStyle || Boolean(styleSrc?.some((s) => s === "'unsafe-inline'" || s.startsWith("'sha") || s.startsWith("'nonce-"))),
    { path: entry, message: "CSP blocks the app's own inline <style>/style attributes — unstyled/blank output", fix: "Add 'unsafe-inline' to style-src or move styles to an external stylesheet." });
  // Password forms need a (optionally hidden) username field for password
  // managers / accessibility (Chrome DOM warning otherwise).
  const passwordForms = [...allHtml.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/gi)]
    .map((m) => m[1]).filter((inner) => /type=["']password["']/i.test(inner));
  const orphanPassword = /type=["']password["']/i.test(allHtml) && passwordForms.length === 0;
  check("password-username", "password forms have a username field",
    !orphanPassword && passwordForms.every((inner) => /autocomplete=["'](?:username|email)["']/i.test(inner)),
    { path: entry, message: orphanPassword ? "password field outside a <form>" : "password form without a username field (password managers/accessibility)", fix: 'Put password fields in a <form> with a username field — visible, or hidden: <input type="text" name="username" autocomplete="username" hidden> — plus autocomplete=current-password/new-password on the password.' });

  // --- Code quality ---
  const legacy: Array<[string, string, RegExp, string]> = [
    ["no-var", "no var declarations", /(?:^|[;{(\n])\s*var\s+[A-Za-z_$]/, "Use const/let."],
    ["no-eval", "no eval/Function constructor", /\beval\s*(?:\?\.)?\s*\(|new\s+Function\s*\(|\bset(?:Timeout|Interval)\s*\(\s*["'`]/, "Remove eval/string timers; parse data or dispatch explicitly."],
    ["no-document-write", "no document.write", /document\.write\s*\(/, "Build DOM with createElement/textContent or templates."],
    ["no-alert", "no alert/confirm/prompt", /(?<![\w$.])(?:alert|confirm|prompt)\s*\(/, "Use in-app dialogs/toasts with proper focus handling."],
    ["no-sync-xhr", "no synchronous XHR", /XMLHttpRequest[\s\S]{0,200}?\.open\([^)]*,\s*false\s*\)/, "Use fetch with async/await."],
    ["safe-innerhtml", "no interpolated innerHTML", /\.innerHTML\s*\+?=\s*(?:`[^`]*\$\{|[^"'`\s;][^;\n]*\+|["'][^"']*["']\s*\+)/, "Interpolated/concatenated innerHTML is an XSS hole; use textContent, DOM building, or escape values."],
    ["no-console-log", "no leftover console.log", /console\.(?:log|debug)\s*\(/, "Remove debug logging before sign-off (console.error/warn for real failures is fine)."],
  ];
  for (const [id, label, re, fix] of legacy) {
    const hit = jsFiles.find((p) => re.test(files.get(p)!)) ?? (re.test(inlineJs) ? entry : undefined);
    check(id, label, !hit, { path: hit, message: `${label} violated`, fix });
  }
  const fetchFiles = jsFiles.filter((p) => /\bfetch\s*\(/.test(files.get(p)!));
  const unhandled = fetchFiles.filter((p) => !/\.catch\s*\(|catch\s*(?:\(|\{)/.test(files.get(p)!));
  if (/\bfetch\s*\(/.test(inlineJs) && !/\.catch\s*\(|catch\s*(?:\(|\{)/.test(inlineJs)) unhandled.push(entry);
  check("fetch-errors", "fetch error handling", unhandled.length === 0,
    { path: unhandled[0], message: "fetch() without error handling", fix: "Wrap fetch in try/catch (or .catch), check response.ok, and show the user an error state with retry." });
  if (interactive) {
    check("ux-states", "loading/empty/error states",
      !/\bfetch\s*\(/.test(js) || /(?:loading|spinner|skeleton|error|retry|empty|no results|nothing)/i.test(allHtml + js),
      { message: "async UI with no loading/error/empty state", fix: "Show loading, empty, and error-with-retry states; a blank or frozen screen is not a finished app." });
  }

  // --- Production-grade: resilience, observability, operability ---
  const hasFetch = /\bfetch\s*\(/.test(js);
  const mutatingFetch = /fetch\s*\([\s\S]{0,300}?method\s*:\s*["'](?:POST|PUT|PATCH|DELETE)["']/i.test(js);
  check("fetch-timeout", "fetch timeout/cancellation",
    !hasFetch || /AbortController|AbortSignal\.timeout|signal\s*:/.test(js),
    { message: "fetch() with no timeout or cancellation — a hung request hangs the UI forever", fix: "Pass an AbortSignal (AbortSignal.timeout(ms) or an AbortController tied to navigation/retry) to every fetch." });
  check("global-error-handler", "global error handling",
    !interactive || /addEventListener\(\s*["'](?:error|unhandledrejection)["']|window\.onerror|reportError/.test(js),
    { message: "no global error/unhandledrejection handler — production failures vanish silently", fix: "Install error/unhandledrejection handlers: recoverable UI + structured report (route/release/message, no PII)." });
  check("retry-backoff", "retry with backoff for network failures",
    !hasFetch || /retry|backoff|setTimeout[\s\S]{0,120}?(?:fetch|attempt)/i.test(js + allHtml),
    { message: "network failure has no retry path", fix: "User retry or bounded backoff+jitter for idempotent requests only." }, true);
  check("idempotency", "idempotency for mutating requests",
    !mutatingFetch || /idempotency/i.test(js),
    { message: "mutating fetch without an idempotency key — a retry can double-apply", fix: "Send Idempotency-Key: crypto.randomUUID() on mutating requests and dedupe server-side." }, true);
  check("offline-degraded", "offline/degraded state",
    !hasFetch || /navigator\.onLine|addEventListener\(\s*["'](?:online|offline)["']|serviceWorker/.test(js),
    { message: "no offline/degraded handling for a networked app", fix: "Detect offline, keep UI usable, queue/pause network work clearly." }, true);
  const cdnScripts = extScripts.filter((t) => /src=["']https?:\/\//i.test(t));
  check("sri", "subresource integrity for CDN scripts",
    cdnScripts.every((t) => /\bintegrity=/i.test(t)),
    { path: entry, message: "CDN <script> without integrity hash (supply-chain risk, ASVS V3/V13)", fix: "Self-host the script or add an integrity hash with crossorigin." });
  check("referrer-policy", "referrer policy",
    /<meta[^>]*name=["']referrer["']/i.test(html),
    { path: entry, message: "no referrer policy meta", fix: 'Add <meta name="referrer" content="strict-origin-when-cross-origin">.' }, true);
  check("og-meta", "social/OG metadata",
    /<meta[^>]*property=["']og:(?:title|description)["']/i.test(html),
    { path: entry, message: "no Open Graph metadata — shared links render bare", fix: "Add og:title, og:description, og:type (and og:image where relevant)." }, true);
  check("manifest", "web app manifest",
    /<link[^>]*rel=["']manifest["']/i.test(html),
    { path: entry, message: "no web app manifest", fix: "Add a manifest (name/icons/theme/display) so it installs like current software." }, true);
  check("forced-colors", "forced-colors (Windows HC) support",
    /forced-colors/i.test(css),
    { message: "no @media (forced-colors: active) support", fix: "Ensure controls/borders remain visible in forced-colors mode (CanvasText/ButtonText, forced-color-adjust where needed)." }, true);
  check("print-css", "print stylesheet",
    /@media\s+print/i.test(css),
    { message: "no print styles", fix: "Add @media print rules (hide chrome, expand content, avoid dark backgrounds)." }, true);
  const usesStorage = /(?:localStorage|sessionStorage)\.(?:setItem|getItem)/.test(js);
  check("versioned-persistence", "versioned client persistence",
    !usesStorage || /version|schema|migrat/i.test(js),
    { message: "localStorage state with no schema version/migration — the next release will read stale shapes", fix: "Store {version,data}; migrate/discard unknown versions; guard JSON.parse." }, true);
  const formatsValues = /toLocale(?:String|DateString|TimeString)|new Date\(|\.toFixed\(/.test(js);
  check("intl-formatting", "Intl locale formatting",
    !formatsValues || /Intl\.(?:NumberFormat|DateTimeFormat|RelativeTimeFormat|ListFormat)/.test(js),
    { message: "dates/numbers formatted without Intl", fix: "Use Intl.NumberFormat/DateTimeFormat for the user locale." }, true);
  const searchInput = inputs.some((t) => /type=["']search["']|(?:id|name|placeholder)=["'][^"']*search/i.test(t));
  check("input-debounce", "debounced/cancelled search input",
    !searchInput || /debounce|setTimeout|AbortController/.test(js),
    { message: "search input fires per keystroke with no debounce/cancellation", fix: "Debounce input and abort superseded requests so INP and the network stay healthy." }, true);
  check("aria-live", "live region for async updates",
    !interactive || /aria-live|role=["'](?:status|alert)["']/.test(allHtml),
    { path: entry, message: "async UI updates with no aria-live/status region", fix: 'Announce results/errors via aria-live="polite" (role="status"/"alert") so assistive tech sees them.' }, true);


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
  lines.push("Also confirm the app has every feature the user asked for, works by keyboard, and looks designed at phone and desktop widths. Then rerun app_debug and app_test {all: true}; answer only when the checklist passes — production-grade and operable, not merely complete.");
  return lines.join("\n");
}
