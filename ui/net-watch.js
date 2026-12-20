// Router request failures in the workspace console.
// The preview frame reports its own network failures (sbx-diag.js); this covers
// the app's own calls to the router (/v1/chat/completions, /v1/tools/execute, ...):
// a dropped connection, DNS failure, QUIC idle timeout or 5xx used to appear only
// in the browser devtools. Rows are marked noFix: they are infrastructure
// problems, not something the auto-fixer can repair by editing the project.
(() => {
  const orig = window.fetch;
  if (typeof orig !== "function" || orig.__kono_watch) return;
  const seen = new Map();
  const report = (text) => {
    const now = Date.now(), prev = seen.get(text);
    if (prev && now - prev < 15000) return; // a retry loop is one row, not a flood
    seen.set(text, now);
    if (seen.size > 100) for (const [k, v] of seen) if (now - v > 60000) seen.delete(k);
    try { if (typeof wspLog === "function" && document.getElementById("wsp-con-b")) wspLog({ level: "error", kind: "network", noFix: true, text }); } catch { /* console not ready */ }
  };
  const routerPath = (input) => {
    try {
      const u = new URL(typeof input === "string" ? input : input?.url ?? String(input), location.href);
      return u.origin === location.origin && u.pathname.startsWith("/v1/") ? u.pathname : "";
    } catch { return ""; }
  };
  const watched = function (input, init) {
    const path = routerPath(input);
    const p = orig.apply(this, arguments);
    if (!path) return p;
    const method = String(init?.method || input?.method || "GET").toUpperCase();
    p.then((res) => {
      if (res && res.status >= 500 && !init?.konoQuiet) report(`${path}: HTTP ${res.status}${res.statusText ? " " + res.statusText : ""} (${method})`);
    }, (err) => {
      if (err?.name === "AbortError" || init?.signal?.aborted) return;
      // keepalive fetches fire at page teardown — the browser drops them by
      // design and the app keeps its local copy. Quiet fetches (conversation
      // saves) are retried/backed off by their own queue and only escalate a
      // toast when the local copy is at risk too. Neither is console material.
      if (init?.keepalive || init?.konoQuiet) return;
      const why = String(err?.message || err || "network error");
      report(`${path}: net error (${method}) ${why} — connection dropped, DNS failure, or idle timeout (e.g. ERR_NAME_NOT_RESOLVED, ERR_QUIC_PROTOCOL_ERROR)`);
    });
    return p;
  };
  watched.__kono_watch = true;
  window.fetch = watched;
})();
