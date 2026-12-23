/* Shared renderer for the server-process settings screens (Routing,
 * Reliability). Pulls the admin-gated /v1/admin/settings snapshot,
 * renders one card per group, validates inline, and applies atomically
 * via PUT (per-field runtime overrides) with revision guarding.
 *
 * Same pattern as ui/onnx-settings.js: process-local values that reset
 * on restart; deployment KONO_* env vars remain the persistent config. */
(function serverSettings() {
  const $id = (s) => document.getElementById(s);
  const escS = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const MONO = "ui-monospace, 'JetBrains Mono', Menlo, monospace";

  function mount(opts) {
    const root = $id(opts.root);
    if (!root) return;
    const groups = opts.groups;
    const prefixes = opts.groupPrefixes ?? (opts.groupPrefix ? [opts.groupPrefix] : []);
    const matchesGroup = (g) => (groups && groups.includes(g)) || prefixes.some((p) => String(g).startsWith(p));
    let snap = null;         // last server snapshot
    let draft = new Map();   // name -> string (user edit, unsaved)
    let dirty = false;
    let busy = false;

    const rowEl = (s) => root.querySelector(`[data-setrow="${CSS.escape(s.name)}"]`);

    function fieldValue(s) {
      const d = draft.get(s.name);
      return d !== undefined ? d : String(s.value);
    }
    function parseField(s, raw) {
      const v = String(raw).trim();
      if (v === "") return { error: "empty" };
      const n = Number(v);
      if (!Number.isFinite(n)) return { error: "not a number" };
      if (n < s.min || n > s.max) return { error: `must be ${s.min}–${s.max} ${s.unit || ""}`.trim() };
      return { value: n };
    }
    function dependentsOf(name) {
      return (snap?.settings || []).filter((s) => (s.dependsOn || []).includes(name));
    }
    function validateDraft() {
      const errors = new Map();
      if (!snap) return errors;
      for (const s of snap.settings) {
        if (!matchesGroup(s.group)) continue;
        const raw = draft.get(s.name);
        if (raw === undefined) continue;
        const p = parseField(s, raw);
        if (p.error) errors.set(s.name, p.error);
      }
      // cross-field mirror of the server's validateRuntimeSettings:
      // silence budget must stay above the first-token slo (it bounds
      // silence on committed streams — needs headroom over SLO)
      const get = (name) => {
        const s = snap.settings.find((x) => x.name === name);
        if (!s) return undefined;
        const raw = draft.get(name);
        if (raw !== undefined) { const p = parseField(s, raw); if (p.value !== undefined) return p.value; }
        return s.value;
      };
      const silence = get("KONO_UPSTREAM_SILENCE_BUDGET_MS");
      const slo = get("KONO_CHAT_TTFT_SLO_MS");
      if (silence !== undefined && slo !== undefined && silence <= slo && (draft.has("KONO_UPSTREAM_SILENCE_BUDGET_MS") || draft.has("KONO_CHAT_TTFT_SLO_MS"))) {
        errors.set("KONO_UPSTREAM_SILENCE_BUDGET_MS", `must exceed the first-token SLO (${slo} ms)`);
      }
      return errors;
    }
    function render() {
      if (!snap) { root.innerHTML = `<div class="setgroup-h"><b>Loading…</b></div>`; return; }
      const errors = validateDraft();
      const relevant = snap.settings.filter((s) => matchesGroup(s.group));
      const byGroup = new Map();
      for (const s of relevant) {
        if (!byGroup.has(s.group)) byGroup.set(s.group, []);
        byGroup.get(s.group).push(s);
      }
      let html = `<div class="srvset-meta"><span class="srvset-pill">process-local · resets on restart</span><span class="srvset-rev">revision ${escS(snap.revision)}</span></div>`;
      for (const [group, list] of byGroup) {
        html += `<div class="srvset-group" role="group" aria-label="${escS(group)}"><div class="srvset-group-h">${escS(group.replace(/^[^·]+·\s*/, ""))}</div>`;
        for (const s of list) {
          const raw = fieldValue(s);
          const err = errors.get(s.name);
          const overridden = s.source === "runtime";
          const deps = (s.dependsOn || []).length ? `<span class="srvset-dep" title="depends on: ${escS(s.dependsOn.join(", "))}">deps ${s.dependsOn.length}</span>` : "";
          html += `<div class="srvset-row${overridden ? " srvset-over" : ""}${err ? " srvset-err" : ""}" data-setrow="${escS(s.name)}">
            <div class="srvset-info">
              <div class="srvset-label">${escS(s.label)}${overridden ? '<span class="srvset-badge" title="runtime override — differs from deployment">runtime</span>' : ""}</div>
              <div class="srvset-desc">${escS(s.description)}</div>
              <div class="srvset-name">${escS(s.name)}${deps}</div>
              ${s.dependsOn?.length ? `<div class="srvset-depends">requires ${s.dependsOn.map(escS).join(", ")}</div>` : ""}
              ${err ? `<div class="srvset-errmsg" role="alert">${escS(err)}</div>` : ""}
            </div>
            <div class="srvset-field">
              <input class="srvset-input" inputmode="decimal" autocomplete="off" spellcheck="false" data-setinput="${escS(s.name)}" value="${escS(raw)}" aria-label="${escS(s.label)}" aria-invalid="${err ? "true" : "false"}">
              <span class="srvset-unit">${escS(s.unit || "")}</span>
              <button type="button" class="srvset-reset" data-setreset="${escS(s.name)}" title="${overridden ? "Restore deployment value" : "Reset to deployment default"}" aria-label="Reset ${escS(s.label)}">↺</button>
            </div>
          </div>`;
        }
        html += `</div>`;
      }
      html += `<div class="srvset-actions"><button type="button" class="btn ghost" data-srvset="resetall" ${snap.settings.some((s) => s.source === "runtime") ? "" : "disabled"}>Restore deployment</button><button type="button" class="btn" data-srvset="apply" ${busy || errors.size || !dirty ? "disabled" : ""}>${busy ? "Applying…" : "Apply changes"}</button></div>
      <div class="srvset-note">Applied instantly to this server process; cleared on restart. Deployment values come from the server's <code>KONO_*</code> environment.</div>`;
      root.innerHTML = html;
    }

    async function load() {
      root.innerHTML = `<div class="setgroup-h"><b>Loading server settings…</b></div>`;
      try {
        const res = await req("/v1/admin/settings", { admin: true, purpose: "server settings", expect: (d) => d && Array.isArray(d.settings) });
        snap = res; draft = new Map(); dirty = false; render();
      } catch (e) {
        const msg = e?.message || String(e);
        root.innerHTML = `<div class="srvset-locked"><b>Server settings unavailable</b><span>${escS(msg)}</span><small>Set an admin password in Tools → Connection, or configure ADMIN_SECRET on the server.</small></div>`;
      }
    }

    async function apply() {
      if (!snap || busy) return;
      const errors = validateDraft();
      if (errors.size) { render(); return; }
      const values = {};
      for (const [name] of draft) {
        const s = snap.settings.find((x) => x.name === name);
        if (!s) continue;
        const p = parseField(s, draft.get(name));
        if (p.value !== undefined) values[name] = p.value;
      }
      if (!Object.keys(values).length) { draft.clear(); dirty = false; render(); return; }
      busy = true; render();
      try {
        const res = await req("/v1/admin/settings", { admin: true, method: "PUT", body: { revision: snap.revision, values }, purpose: "apply server settings", expect: (d) => d && Array.isArray(d.settings) });
        snap = res; draft = new Map(); dirty = false;
        toast("Server settings applied — live in this process");
      } catch (e) {
        toast(e?.message || "Apply failed", true);
        if (/reload before applying/i.test(e?.message || "")) await load();
      } finally { busy = false; render(); }
    }

    async function restoreAll() {
      if (!snap || busy) return;
      busy = true; render();
      try {
        const res = await req("/v1/admin/settings", { admin: true, method: "DELETE", purpose: "restore deployment settings", expect: (d) => d && Array.isArray(d.settings) });
        snap = res; draft = new Map(); dirty = false;
        toast("Deployment configuration restored");
      } catch (e) {
        toast(e?.message || "Restore failed", true);
      } finally { busy = false; render(); }
    }

    root.addEventListener("input", (e) => {
      const input = e.target.closest?.("[data-setinput]");
      if (!input) return;
      draft.set(input.dataset.setinput, input.value);
      dirty = true;
      // lightweight re-validation without nuking focus: update row state in place
      const errors = validateDraft();
      for (const row of root.querySelectorAll("[data-setrow]")) {
        const name = row.getAttribute("data-setrow");
        const s = snap?.settings.find((x) => x.name === name);
        const err = errors.get(name);
        row.classList.toggle("srvset-err", !!err);
        const em = row.querySelector(".srvset-errmsg");
        if (err) { if (em) em.textContent = err; else { const d = document.createElement("div"); d.className = "srvset-errmsg"; d.setAttribute("role", "alert"); d.textContent = err; row.querySelector(".srvset-info")?.appendChild(d); } }
        else em?.remove();
        const inp = row.querySelector("[data-setinput]");
        if (inp) inp.setAttribute("aria-invalid", err ? "true" : "false");
      }
      const applyBtn = root.querySelector('[data-srvset="apply"]');
      if (applyBtn) applyBtn.disabled = busy || errors.size > 0 || !dirty;
    });
    root.addEventListener("click", async (e) => {
      const reset = e.target.closest?.("[data-setreset]");
      if (reset && snap) {
        e.preventDefault();
        const name = reset.getAttribute("data-setreset");
        draft.delete(name);
        const s = snap.settings.find((x) => x.name === name);
        // per-field restore: PUT explicit null for this key only
        busy = true; render();
        try {
          const res = await req("/v1/admin/settings", { admin: true, method: "PUT", body: { revision: snap.revision, values: { [name]: null } }, purpose: "reset setting", expect: (d) => d && Array.isArray(d.settings) });
          snap = res; dirty = false;
          toast(`${s?.label || name} restored to deployment`);
        } catch (err) { toast(err?.message || "Reset failed", true); }
        finally { busy = false; render(); }
        return;
      }
      const act = e.target.closest?.("[data-srvset]")?.getAttribute("data-srvset");
      if (act === "apply") apply();
      else if (act === "resetall") restoreAll();
    });

    globalThis.addEventListener?.("kono-settings-open", () => load());
    // initial load in case the sheet is already open
    load();
    void dependentsOf; // (kept for future inline dependency hints)
    void MONO;
  }

  globalThis.konoMountServerSettings = mount;
})();
