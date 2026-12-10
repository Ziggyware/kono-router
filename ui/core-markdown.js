// ---------- markdown & syntax highlighting ----------
function highlightCode(code, lang = "") {
  lang = (lang || "").toLowerCase().trim();
  const escH = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  if (!code) return "";
  const trimmed = code.trim();
  // Escape unmatched source too: regex-only replacement must never turn raw
  // model output into HTML. Keep source bytes unchanged in the rendered text.
  const colorize = (source, rx, render) => {
    let at = 0, out = "";
    source.replace(rx, (...args) => {
      const offset = args[args.length - 2];
      out += escH(source.slice(at, offset)) + render(...args);
      at = offset + args[0].length;
      return args[0];
    });
    return out + escH(source.slice(at));
  };

  if (lang === "json" || lang === "jsonc" || (!lang && (trimmed.startsWith("{") || trimmed.startsWith("[")) && (trimmed.endsWith("}") || trimmed.endsWith("]")))) {
    // escH leaves quotes alone, so strings are matched on a literal quote.
    return escH(code).replace(/("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g, (match) => {
      let cls = "hl-num";
      if (/^"/.test(match)) {
        if (/:$/.test(match)) cls = "hl-key";
        else cls = "hl-str";
      } else if (/true|false/.test(match)) cls = "hl-bool";
      else if (/null/.test(match)) cls = "hl-null";
      return `<span class="${cls}">${match}</span>`;
    });
  }

  if (["js", "javascript", "ts", "typescript", "jsx", "tsx"].includes(lang)) {
    const rx = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\`|[\s\S])*?`|"(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"|'(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\'])*')|(\b(?:const|let|var|function|return|import|export|from|async|await|class|extends|if|else|for|while|do|try|catch|finally|throw|new|typeof|instanceof|switch|case|default|break|continue|yield|in|of)\b)|(\b(?:true|false|null|undefined|NaN|Infinity)\b)|(\b(?:string|number|boolean|any|void|unknown|never|object|Promise|Array|Record|Set|Map)\b)|(-?\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][A-Za-z0-9_$]*(?=\s*\())/g;
    return colorize(code, rx, (m, comm, str, kw, lit, type, num, fn) => {
      if (comm) return `<span class="hl-comm">${escH(comm)}</span>`;
      if (str) return `<span class="hl-str">${escH(str)}</span>`;
      if (kw) return `<span class="hl-kw">${escH(kw)}</span>`;
      if (lit) return `<span class="hl-lit">${escH(lit)}</span>`;
      if (type) return `<span class="hl-type">${escH(type)}</span>`;
      if (num) return `<span class="hl-num">${escH(num)}</span>`;
      if (fn) return `<span class="hl-fn">${escH(fn)}</span>`;
      return escH(m);
    });
  }

  if (["python", "py"].includes(lang)) {
    const rx = /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"|'(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\'])*')|(\b(?:def|class|return|import|from|as|if|elif|else|for|while|try|except|finally|with|pass|raise|yield|async|await|lambda|global|nonlocal|assert|in|is|not|and|or)\b)|(\b(?:True|False|None)\b)|(\b(?:int|float|str|bool|list|dict|set|tuple|self)\b)|(-?\b\d+(?:\.\d+)?\b)|(@[a-zA-Z_]\w*)/g;
    return colorize(code, rx, (m, comm, str, kw, lit, type, num, dec) => {
      if (comm) return `<span class="hl-comm">${escH(comm)}</span>`;
      if (str) return `<span class="hl-str">${escH(str)}</span>`;
      if (kw) return `<span class="hl-kw">${escH(kw)}</span>`;
      if (lit) return `<span class="hl-lit">${escH(lit)}</span>`;
      if (type) return `<span class="hl-type">${escH(type)}</span>`;
      if (num) return `<span class="hl-num">${escH(num)}</span>`;
      if (dec) return `<span class="hl-dec">${escH(dec)}</span>`;
      return escH(m);
    });
  }

  if (["html", "xml", "svg"].includes(lang) || (!lang && trimmed.startsWith("<") && trimmed.endsWith(">"))) {
    const rx = /(<!--[\s\S]*?-->)|(<!DOCTYPE[^>]*>)|(<\/?)([a-zA-Z0-9\-:]+)|(\s+[a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?|(\/?>)/g;
    return colorize(code, rx, (m, comm, doc, tagOpen, tagName, attrName, attrVal, tagClose) => {
      if (comm) return `<span class="hl-comm">${escH(comm)}</span>`;
      if (doc) return `<span class="hl-doc">${escH(doc)}</span>`;
      if (tagOpen && tagName) return `${escH(tagOpen)}<span class="hl-tag">${escH(tagName)}</span>`;
      if (attrName) return `<span class="hl-attr">${escH(m)}</span>`;
      if (tagClose) return escH(tagClose);
      return escH(m);
    });
  }

  if (["css"].includes(lang)) {
    const rx = /(\/\*[\s\S]*?\*\/)|([.#]?[a-zA-Z_-][a-zA-Z0-9_-]*(?:\s*,\s*[.#]?[a-zA-Z_-][a-zA-Z0-9_-]*)*\s*\{)|([a-zA-Z_-][a-zA-Z0-9_-]*\s*:)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(#(?:[0-9a-fA-F]{3,8})\b)|(\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|deg)?\b)/g;
    return colorize(code, rx, (m, comm, sel, prop, str, hex, num) => {
      if (comm) return `<span class="hl-comm">${escH(comm)}</span>`;
      if (sel) return `<span class="hl-tag">${escH(sel)}</span>`;
      if (prop) return `<span class="hl-attr">${escH(prop)}</span>`;
      if (str) return `<span class="hl-str">${escH(str)}</span>`;
      if (hex) return `<span class="hl-lit">${escH(hex)}</span>`;
      if (num) return `<span class="hl-num">${escH(num)}</span>`;
      return escH(m);
    });
  }

  if (["bash", "sh", "shell", "zsh"].includes(lang)) {
    const rx = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|(\$[a-zA-Z_]\w*|\$\{[^}]+\})|(\b(?:if|then|else|elif|fi|for|while|in|do|done|case|esac|function|return|exit)\b)|(\b(?:echo|cd|ls|mkdir|rm|cp|mv|cat|grep|sed|awk|curl|wget|npm|deno|node|git|docker)\b)|(--?[a-zA-Z0-9_-]+)/g;
    return colorize(code, rx, (m, comm, str, v, kw, cmd, flag) => {
      if (comm) return `<span class="hl-comm">${escH(comm)}</span>`;
      if (str) return `<span class="hl-str">${escH(str)}</span>`;
      if (v) return `<span class="hl-fn">${escH(v)}</span>`;
      if (kw) return `<span class="hl-kw">${escH(kw)}</span>`;
      if (cmd) return `<span class="hl-dec">${escH(cmd)}</span>`;
      if (flag) return `<span class="hl-attr">${escH(flag)}</span>`;
      return escH(m);
    });
  }

  if (["sql"].includes(lang)) {
    const rx = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*')|(\b(?:SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|DROP|ALTER|ADD|INDEX|JOIN|INNER|LEFT|RIGHT|FULL|OUTER|ON|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|UNION|ALL|AS|AND|OR|NOT|NULL|IS|LIKE|IN|BETWEEN|EXISTS|CASE|WHEN|THEN|ELSE|END)\b)|(-?\b\d+(?:\.\d+)?\b)/gi;
    return colorize(code, rx, (m, comm, str, kw, num) => {
      if (comm) return `<span class="hl-comm">${escH(comm)}</span>`;
      if (str) return `<span class="hl-str">${escH(str)}</span>`;
      if (kw) return `<span class="hl-kw">${escH(kw)}</span>`;
      if (num) return `<span class="hl-num">${escH(num)}</span>`;
      return escH(m);
    });
  }

  const diffLike = ["diff", "patch", "udiff"].includes(lang) ||
    (!lang && /^(?:diff --git|--- [^\n]+\n\+\+\+ |@@ -\d)/m.test(trimmed)) ||
    (lang === "" && /^(?:[+-]|@@ |diff --git|index [0-9a-f]|--- |\+\+\+ )/m.test(trimmed) && /^(?:[+-]|@@ | |diff --git|index |--- |\+\+\+ |\\ No newline)/m.test(trimmed));
  if (diffLike) {
    return code.split('\n').map((line) => {
      let cls = 'hl-diff-ctx';
      if (/^(?:\+\+\+|---)/.test(line)) cls = 'hl-diff-meta';
      else if (/^\+/.test(line)) cls = 'hl-diff-add';
      else if (/^-/.test(line)) cls = 'hl-diff-del';
      else if (/^@@/.test(line)) cls = 'hl-diff-hunk';
      else if (/^(?:diff --git|index |new file mode|deleted file mode|similarity index|rename from|rename to|old mode|new mode)/.test(line)) cls = 'hl-diff-meta';
      else if (/^\\ No newline at end of file/.test(line)) cls = 'hl-diff-meta';
      return `<span class="hl-diff-line ${cls}">${escH(line)}</span>`;
    }).join('\n');
  }

  return escH(code);
}

const mdlib = Promise.all([
  import("https://cdn.jsdelivr.net/npm/marked@18.1.3/lib/marked.esm.js"),
  import("https://cdn.jsdelivr.net/npm/dompurify@3.4.17/dist/purify.es.mjs"),
  import("https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11.12.0/es/highlight.min.js"),
]).then(([m, p, h]) => {
  // Chat is markdown, not a host document: unfenced HTML (from a user paste,
  // an inline `<header>` example, or a stray proxy page) renders as literal
  // text, matching the offline fallback. Fenced code blocks are unaffected.
  m.marked.use({ renderer: { html: (token) => esc(typeof token === "string" ? token : token?.text ?? "") } });
  return { marked: m.marked, purify: p.default, hljs: h.default };
}).catch(() => null);
let MD = null;
mdlib.then((x) => { MD = x; $$(".md[data-src]").forEach((el) => renderMd(el, el.dataset.src)); });

async function copyText(text, button) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard is unavailable in this browser or context");
    await navigator.clipboard.writeText(text);
    if (button) {
      const prior = button.getAttribute("aria-label");
      button.classList.add("copied");
      button.setAttribute("aria-label", "Copied to clipboard");
      setTimeout(() => { button.classList.remove("copied"); if (prior) button.setAttribute("aria-label", prior); }, (globalThis.konoTiming?.('timing_core_markdown_1') ?? 1800));
    }
    toast("Copied to clipboard");
  } catch (err) { toast(`Copy failed: ${err.message}`, true); }
}

function postProcessCode(el, final) {
  for (const pre of $$("pre", el)) {
    if (pre.closest(".code-block")) continue;
    const code = $("code", pre);
    const rawText = (code ?? pre).textContent;
    const lang = (code?.className || "").match(/language-([a-zA-Z0-9_-]+)/)?.[1] || "";
    const isApp = (lang === "html" || /<!doctype html|<html/i.test(rawText) || (rawText.includes("<canvas") && rawText.includes("<script")));
    const diffLike = ["diff", "patch", "udiff"].includes(lang) || /^(?:diff --git|--- [^\n]+\n\+\+\+ |@@ -\d)/m.test(rawText);
    if (code && !code.dataset.hl && (final || diffLike)) {
      try {
        // Diffs get our line-level formatter even during streaming so +/-
        // coloring appears live; other languages wait for final to avoid churn.
        if (diffLike) code.innerHTML = highlightCode(rawText, lang);
        else if (MD?.hljs) MD.hljs.highlightElement(code);
        else code.innerHTML = highlightCode(rawText, lang);
      } catch { code.innerHTML = highlightCode(rawText, lang); }
      if (final || diffLike) code.dataset.hl = final ? "1" : "stream";
      if (diffLike) code.dataset.hlSrcLen = String(rawText.length);
    } else if (code && diffLike && code.dataset.hl === "stream" && code.dataset.hlSrcLen !== String(rawText.length)) {
      // Streaming diff grew: re-apply lightweight line coloring.
      try { code.innerHTML = highlightCode(rawText, lang); code.dataset.hlSrcLen = String(rawText.length); } catch {}
    }
    const block = document.createElement("div");
    block.className = "code-block" + (diffLike ? " diff-block" : "");
    block.innerHTML = `<div class="code-bar"><span class="lang"><span class="code-dot"></span>${esc(lang || (diffLike ? "diff" : "code"))}</span><div class="actions">${diffLike ? `<button class="btn q btn-copy-diff" title="Copy as patch/diff">Copy patch</button>` : ""}${isApp ? `<button class="btn q btn-run-app">▶ Run in Sandbox</button>` : ""}</div></div><div class="code-float"><button type="button" class="code-copy-icon" aria-label="Copy code" title="Copy code"><svg aria-hidden="true"><use href="#i-copy"/></svg></button></div>`;
    pre.parentNode.insertBefore(block, pre);
    block.appendChild(pre);
    block._sbxRaw = rawText; block._sbxLang = lang;
    const foot = document.createElement("div");
    foot.className = "code-footer";
    foot.innerHTML = `<button type="button" class="code-copy-bottom" aria-label="Copy code"><svg aria-hidden="true"><use href="#i-copy"/></svg> ${diffLike ? "Copy patch" : "Copy code"}</button>`;
    block.appendChild(foot);
    for (const btn of $$(".code-copy-icon, .code-copy-bottom, .btn-copy-diff", block)) btn.onclick = () => copyText(rawText, btn);
    const runBtn = $(".btn-run-app", block);
    if (runBtn) runBtn.onclick = () => launchAppSandbox(sbxAssemble(block), "Interactive App");
  }
}

function renderMd(el, text, final = true) {
  if (!MD) {
    // Protect fenced source from prose markup and preserve its exact contents.
    const blocks = [];
    const marker = `KONOCODE${Math.random().toString(36).slice(2)}BLOCK`;
    let s = text.replace(/^```([a-zA-Z0-9_-]*)[^\S\n]*\n([\s\S]*?)(?:^```[^\S\n]*$|(?![\s\S]))/gm, (_m, lang, code) => {
      const token = `${marker}${blocks.length}END`;
      blocks.push(`<pre><code class="language-${esc(lang)}">${esc(code)}</code></pre>`);
      return token;
    });
    s = esc(s);
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    s = s.replace(/\n\n/g, "<p></p>");
    s = s.replace(/\n/g, "<br>");
    s = s.replace(new RegExp(`${marker}(\\d+)END`, "g"), (_m, n) => blocks[Number(n)] ?? "");
    el.innerHTML = s;
    postProcessCode(el, final);
    if (final) el.dataset.src = text;
    return;
  }
  delete el.dataset.src;
  el.innerHTML = MD.purify.sanitize(MD.marked.parse(text, { gfm: true, breaks: false }), {
    ADD_ATTR: ["target"],
    FORBID_TAGS: ["style", "title", "head", "meta", "link", "base", "form", "input", "button", "select", "textarea", "iframe", "object", "embed", "frame", "frameset", "script"],
  });
  for (const a of $$("a", el)) { a.target = "_blank"; a.rel = "noopener noreferrer"; }
  postProcessCode(el, final);
}

