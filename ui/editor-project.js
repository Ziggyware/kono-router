// Shared, bounded virtual project helpers. They only inspect the supplied workspace;
// imports and tsconfig never cause filesystem or network access.
function editorProjectFile(path) {
  return /\.(?:[cm]?[jt]s|[jt]sx|html?)$/i.test(path) || /(?:^|\/)(?:package|tsconfig|jsconfig)\.json$/i.test(path);
}
function editorProjectSelect(files, currentPath, source = "") {
  const dir = String(currentPath).replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  const candidates = files.filter(f => f && typeof f.path === 'string' && editorProjectFile(f.path)).map((f, i) => ({ f, i }));
  const normalize = value => {
    const parts = [];
    for (const part of value.replace(/\\/g, '/').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop(); else parts.push(part);
    }
    return parts.join('/');
  };
  const imports = [];
  for (const match of String(source).slice(0, 100000).matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["']([^"']+)["']/g)) {
    const spec = match[1];
    if (spec.startsWith('.')) imports.push({ local: normalize(dir + '/' + spec).replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, '') });
    else if (!/^[a-z]+:|^\//i.test(spec)) imports.push({ package: spec.startsWith('@') ? spec.split('/').slice(0,2).join('/') : spec.split('/')[0] });
    if (imports.length >= 256) break;
  }
  const score = f => {
    const p = normalize(f.path);
    if (p === normalize(currentPath)) return 0;
    if (/(?:^|\/)(?:tsconfig|jsconfig)\.json$/i.test(p) && (!p.includes('/') || dir === p.slice(0, p.lastIndexOf('/')) || dir.startsWith(p.slice(0, p.lastIndexOf('/')) + '/'))) return 1;
    if (imports.some(i => i.local && (p === i.local || p.startsWith(i.local + '.') || p.startsWith(i.local + '/')) || i.package && (p.startsWith('node_modules/' + i.package + '/') || p.includes('/node_modules/' + i.package + '/')))) return 2;
    if (dir && p.startsWith(dir + '/') && !/(?:^|\/)node_modules\//.test(p)) return 3;
    if (/\.d\.[cm]?ts$/i.test(p) && !/(?:^|\/)node_modules\//.test(p)) return 4;
    if (!/(?:^|\/)node_modules\//.test(p)) return 5;
    return 6;
  };
  for (const candidate of candidates) candidate.priority = score(candidate.f);
  candidates.sort((a,b) => a.priority - b.priority || a.i - b.i);
  const selected = []; let bytes = 0;
  for (const { f } of candidates) {
    const size = Number.isFinite(f.bytes) && f.bytes >= 0 ? f.bytes : 0;
    if (selected.length >= 120 || size > 100000 || bytes + size > 2000000) continue;
    selected.push(f); bytes += size;
  }
  return selected;
}
function editorProjectOptions(ts, files, current) {
  const options = { allowJs: true, checkJs: true, noLib: true, noEmit: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
  let dir = current.slice(0, current.lastIndexOf('/')) || '/';
  for (;;) {
    const prefix = dir === '/' ? '' : dir;
    const configPath = [prefix + '/tsconfig.json', prefix + '/jsconfig.json'].find(p => files.has(p));
    if (configPath) {
      const parsed = ts.parseConfigFileTextToJson(configPath, files.get(configPath));
      const c = parsed.error ? null : parsed.config?.compilerOptions;
      if (c && typeof c === 'object' && !Array.isArray(c)) {
        if (typeof c.baseUrl === 'string' && c.baseUrl.length <= 500 && !/^[a-z]+:|^\/\//i.test(c.baseUrl)) options.baseUrl = ts.getNormalizedAbsolutePath(c.baseUrl, dir);
        if (c.paths && typeof c.paths === 'object' && !Array.isArray(c.paths)) {
          const paths = Object.create(null);
          for (const [key, value] of Object.entries(c.paths).slice(0, 100)) {
            if (key.length <= 500 && Array.isArray(value) && value.length <= 20 && value.every(x => typeof x === 'string' && x.length <= 500 && !/^[a-z]+:|^\/\//i.test(x))) paths[key] = value;
          }
          options.paths = paths;
          options.pathsBasePath = dir;
        }
      }
      break;
    }
    if (dir === '/') break;
    dir = dir.slice(0, dir.lastIndexOf('/')) || '/';
  }
  return options;
}

// Scan only static HTML syntax. This never executes markup, scripts, or loads URLs.
// Raw-text elements are skipped so JavaScript strings/comments do not create IDs.
function editorHtmlScan(source) {
  const scripts = [], ids = [], tagStart = /<(?:!--|\/?[a-zA-Z][a-zA-Z0-9-]*\b)/g;
  let cursor = 0, examined = 0;
  while (cursor < source.length && examined++ < 20000) {
    tagStart.lastIndex = cursor;
    const found = tagStart.exec(source);
    if (!found) break;
    const start = found.index;
    if (source.startsWith('<!--', start)) {
      const end = source.indexOf('-->', start + 4); cursor = end < 0 ? source.length : end + 3; continue;
    }
    const closing = source[start + 1] === '/';
    const tag = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(source.slice(start));
    if (!tag) { cursor = start + 1; continue; }
    let end = start + tag[0].length, quote = '';
    for (; end < source.length; end++) {
      const c = source[end];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    if (end >= source.length) break;
    const name = tag[1].toLowerCase(), attrs = Object.create(null), rest = source.slice(start + tag[0].length, end);
    // Parse attributes without evaluating HTML entities. Restrict IDs below to safe literal names.
    const attr = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    for (const m of rest.matchAll(attr)) { const key = m[1].toLowerCase(); if (!(key in attrs)) attrs[key] = m[2] ?? m[3] ?? m[4] ?? ''; }
    cursor = end + 1;
    if (closing) continue;
    if (/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/.test(attrs.id || '')) ids.push({ id: attrs.id, tag: name });
    if (['script', 'style', 'textarea', 'title'].includes(name)) {
      const close = new RegExp('</' + name + '\\s*[^>]*>', 'ig'); close.lastIndex = cursor;
      const hit = close.exec(source), contentEnd = hit ? hit.index : source.length;
      if (name === 'script' && !('src' in attrs) && (!attrs.type || /^(?:module|(?:text|application)\/(?:java|ecma)script)$/i.test(attrs.type.trim()))) scripts.push({ start: cursor, end: contentEnd });
      cursor = hit ? close.lastIndex : source.length;
    }
  }
  return { scripts, ids };
}
function editorHtmlScript(source, offset) {
  const block = editorHtmlScan(source).scripts.find(s => s.start <= offset && offset <= s.end);
  if (!block) return null;
  // Preserve UTF-16 offsets and line numbers exactly, masking non-script HTML.
  const mask = s => s.replace(/[^\r\n]/g, ' ');
  return mask(source.slice(0, block.start)) + source.slice(block.start, block.end) + mask(source.slice(block.end));
}
function editorHtmlTypes(files) {
  const ids = new Map();
  for (const [name, text] of files) {
    if (!/\.html?$/i.test(name) || typeof text !== 'string' || text.length > 100000) continue;
    for (const { id, tag } of editorHtmlScan(text).ids) {
      if (!ids.has(id)) ids.set(id, new Set());
      ids.get(id).add(tag);
      if (ids.size >= 256) break;
    }
    if (ids.size >= 256) break;
  }
  const getType = tag => {
    const t = JSON.stringify(tag);
    return `KonoHtmlElement<${t}>`;
  };
  const methods = [];
  for (const [id, tags] of ids) {
    // Conflicting IDs across pages cannot be inferred safely.
    if (tags.size !== 1) continue;
    const type = getType([...tags][0]);
    methods.push(`getElementById(elementId: ${JSON.stringify(id)}): ${type} | null;`, `querySelector(selectors: ${JSON.stringify('#' + id)}): ${type} | null;`);
  }
  return methods.length ? `type KonoHtmlElement<T extends string> = T extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[T] : T extends keyof SVGElementTagNameMap ? SVGElementTagNameMap[T] : Element;\ninterface Document { ${methods.join('\n')} }` : '';
}
