function boostProfiles() {
  const raw = store.get('boost.profiles', {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 12) throw new Error('Invalid saved boost profiles');
  return Object.fromEntries(Object.entries(raw).map(([name, config]) => {
    if (!/^[\w -]{1,40}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name) || Object.hasOwn(BOOST_PRESETS, name)) throw new Error('Invalid custom profile name');
    return [name, boostParse(config)];
  }));
}
function boostSaveConfig(config) {
  const c = boostParse(config);
  if (!store.set('boost.config', c)) throw new Error('Configuration not saved: browser storage unavailable');
  boostConfig = c;
  return c;
}
function boostSaveProfile(name, config) {
  if (!/^[\w -]{1,40}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name) || Object.hasOwn(BOOST_PRESETS, name)) throw new Error('Choose a unique custom name (letters, numbers, spaces or hyphens; up to 40 characters)');
  const profiles = boostProfiles();
  if (!Object.hasOwn(profiles, name) && Object.keys(profiles).length >= 12) throw new Error('Maximum 12 custom profiles');
  const next = { ...profiles, [name]: boostParse(config) };
  if (!store.set('boost.profiles', next)) throw new Error('Profile storage unavailable');
}
function boostImport(text) {
  if (text.length > 50000) throw new Error('Profile import too large');
  const data = JSON.parse(text);
  if (!data || data.version !== 1 || !data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles)) throw new Error('Expected version 1 boost profile bundle');
  const entries = Object.entries(data.profiles);
  if (!entries.length || entries.length > 12) throw new Error('Import 1–12 named profiles');
  const profiles = { ...boostProfiles() };
  for (const [name, config] of entries) {
    if (!/^[\w -]{1,40}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name) || Object.hasOwn(BOOST_PRESETS, name)) throw new Error('Invalid or reserved profile name');
    if (Object.hasOwn(profiles, name)) throw new Error('Import would overwrite profile ' + name);
    profiles[name] = boostParse(config);
  }
  if (Object.keys(profiles).length > 12 || !store.set('boost.profiles', profiles)) throw new Error('Too many profiles or storage unavailable');
}
function boostDownload(name, value) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_boost_profiles_1') ?? 1000));
}
