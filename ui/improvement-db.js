// Each history update uses an IndexedDB revision check to avoid lost updates
// between tabs. Source snapshots are local to this browser, not cloud backup.
let improvementDB;
function improvementDatabase() {
  if (!improvementDB) improvementDB = new Promise((resolve, reject) => {
    const request = indexedDB.open('kono-improvement-history', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('History storage unavailable; no automatic writes allowed'));
    request.onblocked = () => reject(new Error('History database is blocked by another tab'));
  }).catch((error) => { improvementDB = null; throw error; });
  return improvementDB;
}
async function improvementLoad(key) {
  const db = await improvementDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction('files').objectStore('files').get(key);
    request.onsuccess = () => { try { resolve(improvementRecord(request.result)); } catch (e) { reject(e); } };
    request.onerror = () => reject(new Error('Could not read improvement history'));
  });
}
async function improvementStore(key, record) {
  const db = await improvementDatabase(), next = improvementRecord(record);
  next.rev++;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite'), store = tx.objectStore('files');
    let failure = 'Could not save history; no further automatic writes allowed';
    const read = store.get(key);
    read.onsuccess = () => {
      if ((read.result?.rev ?? 0) !== record.rev) { failure = 'History changed in another tab; reload before continuing'; tx.abort(); return; }
      store.put(next, key);
    };
    tx.oncomplete = () => resolve(next);
    tx.onabort = tx.onerror = () => reject(new Error(failure));
  });
}

async function improvementExclusive(key, work) {
  if (!navigator.locks) throw new Error('Automatic improvement requires browser Web Locks');
  return navigator.locks.request('kono-boost-workspace:' + JSON.stringify(JSON.parse(key).slice(0, 2)), { ifAvailable: true }, (outer) => {
    if (!outer) throw new Error('Another tab is mutating this workspace');
    return navigator.locks.request('kono-improvement:' + key, { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error('Another tab is improving this file; wait and refresh history');
    return work();
    });
  });
}
async function improvementRun(action = 'improve', index = null) {
  if (improvement.job) return;
  const key = improvementKey(wsp.editing);
  try {
    await improvementExclusive(key, () => key === improvementKey(wsp.editing) ? improvementRunLocked(action, index, { manual: action === 'choose' || action === 'keep' }) : undefined);
  } catch (e) { improvement.blocked = true; improvement.note = e.message; improvementRender(); }
}
async function improvementClear(key, record) {
  await improvementExclusive(key, async () => {
    const next = improvementRecord(null); next.rev = record.rev;
    next.paused = true; next.note = 'History cleared. Resume explicitly to continue.';
    await improvementStore(key, next);
  });
}
