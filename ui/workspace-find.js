// Bounded glob matching without regular-expression backtracking. Paths use '/';
// users may type Windows-style separators. A bare folder matches any segment.
function findGlob(pattern, path) {
  const tokens = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') { i++; tokens.push('tree'); }
      else tokens.push('glob');
    } else tokens.push(pattern[i]);
  }
  let suffix = Array(path.length + 1).fill(false); suffix[path.length] = true;
  for (const token of tokens.reverse()) {
    const next = Array(path.length + 1).fill(false); let slash = false;
    for (let j = path.length; j >= 0; j--) {
      if (token === 'tree') { if (path[j] === '/' && suffix[j + 1]) slash = true; next[j] = suffix[j] || slash; }
      else if (token === '*' || token === 'glob') next[j] = suffix[j] || (j < path.length && (token === 'glob' || path[j] !== '/') && next[j + 1]);
      else next[j] = j < path.length && (token === '?' ? path[j] !== '/' : token === path[j]) && suffix[j + 1];
    }
    suffix = next;
  }
  return suffix[0];
}
function findParseFilters(value) {
  if (typeof value !== 'string' || value.length > 2000) throw new Error('File filters must be at most 2,000 characters');
  const filters = { includeDirs: [], excludeDirs: [], includeFiles: [], excludeFiles: [] };
  const entries = value.split(';').map((s) => s.trim()).filter(Boolean);
  if (entries.length > 40) throw new Error('Use at most 40 file filters');
  for (let entry of entries) {
    const excluded = entry.startsWith('!'); if (excluded) entry = entry.slice(1).trim();
    entry = entry.replace(/\\/g, '/').replace(/^\.\//, '');
    const dir = entry.endsWith('/'); entry = entry.replace(/\/+$/, '');
    if (!entry || entry.startsWith('/') || entry.length > 300 || /[\u0000-\u001f]/.test(entry) || entry.split('/').some((x) => !x || x === '.' || x === '..')) throw new Error('Invalid filter: use workspace-relative folders or file globs');
    filters[(excluded ? 'exclude' : 'include') + (dir ? 'Dirs' : 'Files')].push(entry);
  }
  return filters;
}
function findMatchesPath(path, filters) {
  const parts = path.split('/'), filename = parts.pop(), dirs = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  const matchDir = (pattern) => dirs.some((dir) => findGlob(pattern, pattern.includes('/') ? dir : dir.split('/').pop()));
  const matchFile = (pattern) => findGlob(pattern, pattern.includes('/') ? path : filename);
  return (!filters.includeDirs.length || filters.includeDirs.some(matchDir)) &&
    (!filters.includeFiles.length || filters.includeFiles.some(matchFile)) &&
    !filters.excludeDirs.some(matchDir) && !filters.excludeFiles.some(matchFile);
}
function findTextMatches(line, query, options = {}) {
  if (!query) return [];
  const norm = (s) => options.caseSensitive ? s : s.toLowerCase();
  if ((options.exclude || []).some((s) => s && norm(line).includes(norm(s)))) return [];
  // Escaped literal regex avoids shifted offsets when Unicode lowercasing expands.
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped, options.caseSensitive ? 'gu' : 'giu');
  const word = (s) => Boolean(s && /[\p{L}\p{N}_$]/u.test(s));
  const found = [];
  for (const match of line.matchAll(re)) {
    const at = match.index;
    if (!options.wholeWord || (!word(line[at - 1]) && !word(line[at + match[0].length]))) found.push(at);
    if (found.length >= 301) break;
  }
  return found;
}
