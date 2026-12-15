// ---- workspace split pane: bounded, coalesced full-file reads ----------------
const wsReadFlights = new Map();
const wsReadFailures = new Map();
let wsReadFailureScope = "";
const WS_READ_PAGE_BYTES = 16384;
const WS_READ_MAX_BYTES = 2 * 1024 * 1024; // Existing durable-file safety ceiling.
const wsReadScope = () => JSON.stringify([sessionId(), typeof creds === 'function' ? creds().url : '']);
const wsReadKey = (path) => JSON.stringify([wsReadScope(), path]);
const wsReadArgs = (path, offset = 0, sha) => ({ path, byte_offset: offset, byte_length: WS_READ_PAGE_BYTES, encoding: 'base64', ...(sha ? { expect_sha256: sha } : {}) });
function wspBytesBase64(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(raw);
}
function wsReadFull(path, initialPage) {
  const key = wsReadKey(path), existing = wsReadFlights.get(key);
  if (existing) return existing;
  const scope = wsReadScope();
  const checkScope = () => { if (scope !== wsReadScope()) throw new Error('Workspace changed during file read'); };
  const attempt = async (firstPage) => {
    checkScope();
    let page = await (firstPage ?? wsExec('fs_read', wsReadArgs(path)));
    const first = page, total = first?.bytes, sha = first?.sha256;
    if (!Number.isSafeInteger(total) || total < 0 || total > WS_READ_MAX_BYTES || typeof sha !== 'string' || !sha) throw new Error(`Invalid file read metadata for ${path}`);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (;;) {
      checkScope();
      const length = Math.min(WS_READ_PAGE_BYTES, total - offset), end = offset + length;
      if (page && (page.bytes !== total || page.sha256 !== sha)) {
        throw new Error(`File changed during read: ${path}; refresh before retrying`);
      }
      if (!page || page.path !== path || page.encoding !== 'base64' ||
          page.start_byte !== offset || page.end_byte !== end || page.range_bytes !== length ||
          page.next_byte_offset !== (end < total ? end : null) || page.truncated !== (end < total) || typeof page.content !== 'string') {
        throw new Error(`File read made no valid progress for ${path}; response is truncated, stale or unsupported`);
      }
      let raw;
      try { raw = atob(page.content); } catch { throw new Error(`Invalid/truncated file bytes for ${path}`); }
      if (raw.length !== length) throw new Error(`Incomplete file page for ${path}; increase the server tool-result budget`);
      for (let i = 0; i < raw.length; i++) bytes[offset + i] = raw.charCodeAt(i);
      offset = end;
      if (offset === total) break;
      page = await wsExec('fs_read', wsReadArgs(path, offset, sha));
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const actual = wspBytesBase64(digest.subarray(0, 16)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (actual !== sha) throw new Error(`File changed during read: ${path}; refresh before retrying`);
    checkScope();
    wsReadFailures.delete(key);
    return { ...first, content: first.binary ? wspBytesBase64(bytes) : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      encoding: first.binary ? 'base64' : 'utf8', truncated: false, next_byte_offset: null, range_bytes: total, end_byte: total };
  };
  // A file being written while it pages (agent edits, autosave) used to
  // surface "File changed during read" on every refresh. Retry the
  // whole read against a fresh snapshot instead; only a file that
  // keeps changing through every attempt reports the error.
  const pending = (async () => {
    for (let n = 0; ; n++) {
      try { return await attempt(n === 0 ? initialPage : undefined); }
      catch (e) {
        const changed = /changed during|changed since/i.test(String(e?.message ?? e));
        if (!changed || n >= 3) throw e;
        checkScope();
        await new Promise((r) => setTimeout(r, 200 * (n + 1)));
      }
    }
  })();
  const flight = pending.finally(() => { if (wsReadFlights.get(key) === flight) wsReadFlights.delete(key); });
  wsReadFlights.set(key, flight);
  return flight;
}
