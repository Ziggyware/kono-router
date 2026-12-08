const BOOST_WEIGHTS = Object.freeze({ correctness: 5, security: 5, modernization: 5, performance: 3, accessibility: 4, maintainability: 4, testing: 4, architecture: 3, observability: 3 });
const BOOST_DEFAULT = Object.freeze({ version: 1, scope: 'file', path: '', include: '**/*', exclude: '**/node_modules/**,**/vendor/**,**/dist/**,**/build/**,**/*.min.js,**/*.lock', target: 'existing', intensity: 'balanced', maxFiles: 10, model: '', objectives: '', weights: BOOST_WEIGHTS });
const BOOST_PRESETS = Object.freeze({
  'Modern balanced': { weights: BOOST_WEIGHTS, target: 'existing', intensity: 'balanced' },
  'Modern web': { weights: { ...BOOST_WEIGHTS, modernization: 5, accessibility: 5, observability: 4 }, target: 'web2024', intensity: 'deep' },
  'Correctness and security': { weights: { ...BOOST_WEIGHTS, correctness: 5, security: 5, modernization: 2, testing: 5 }, target: 'existing', intensity: 'focused' },
  'Performance and architecture': { weights: { ...BOOST_WEIGHTS, performance: 5, architecture: 5, observability: 5 }, target: 'existing', intensity: 'deep' },
});
function boostParse(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Boost configuration must be an object');
  if (Object.keys(raw).some((k) => !Object.hasOwn(BOOST_DEFAULT, k))) throw new Error('Unknown boost configuration field');
  const c = { ...BOOST_DEFAULT, ...raw, weights: { ...BOOST_WEIGHTS, ...raw.weights } };
  if (c.version !== 1 || !['file', 'folder', 'workspace'].includes(c.scope) || !['existing', 'web2024', 'node22', 'deno2'].includes(c.target) || !['focused', 'balanced', 'deep'].includes(c.intensity) || !Number.isInteger(c.maxFiles) || c.maxFiles < 1 || c.maxFiles > 25) throw new Error('Invalid boost scope, target, intensity or budget');
  for (const [key, max] of Object.entries({ path: 300, include: 600, exclude: 600, objectives: 1200, model: 120 })) if (typeof c[key] !== 'string' || c[key].length > max || /[\u0000-\u0008]/.test(c[key])) throw new Error('Invalid boost ' + key);
  if (c.path && (/^(?:\/|[a-z]:)/i.test(c.path) || c.path.split('/').some((p) => p === '..' || p === '.') || /[\\\r\n]/.test(c.path))) throw new Error('Use a workspace-relative path without traversal');
  if (raw.weights !== undefined && (!raw.weights || typeof raw.weights !== 'object' || Array.isArray(raw.weights) || Object.keys(raw.weights).some((k) => !Object.hasOwn(BOOST_WEIGHTS, k)))) throw new Error('Unknown priority');
  for (const weight of Object.values(c.weights)) if (!Number.isInteger(weight) || weight < 0 || weight > 5) throw new Error('Priority weights must be 0–5');
  if (!Object.values(c.weights).some(Boolean)) throw new Error('Select at least one boost priority');
  return c;
}
let boostConfig;
try { boostConfig = boostParse(store.get('boost.config', {})); } catch { boostConfig = boostParse({}); }
function boostGlob(pattern, path) {
  if (pattern.length > 600 || path.length > 512) return false;
  const tokens = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*' && pattern[i + 1] === '*') { i++; if (pattern[i + 1] === '/') { i++; tokens.push('tree'); } else tokens.push('glob'); }
    else tokens.push(pattern[i]);
  }
  // Dynamic programming bounds hostile star-heavy globs; no regex backtracking.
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
const BOOST_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|css|html?|json)$/i;
function boostMatches(c, path, selected = '') {
  const root = (c.path || selected).replace(/\/+$/, '');
  if (c.scope === 'file' && path !== root) return false;
  if (c.scope === 'folder' && (!root || !path.startsWith(root + '/'))) return false;
  const patterns = (s) => s.split(',').map((p) => p.trim()).filter(Boolean);
  return BOOST_SOURCE.test(path) && patterns(c.include).some((p) => boostGlob(p, path)) && !patterns(c.exclude).some((p) => boostGlob(p, path));
}
