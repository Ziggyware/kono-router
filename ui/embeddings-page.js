// Dedicated embeddings administration + processing page (#embeddings).
// Service health, catch-up/ingest/backfill processing, manual embed and
// indexing, every index, stored-embedding browser, and search test —
// over the existing /v1/rag admin surface. Refresh is manual or an
// opt-in 15s timer that only runs while the view is visible.
(function embeddingsPage() {
  const root = document.querySelector("#v-embeddings");
  if (!root) return;
  const $id = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const status = (t, bad) => {
    const s = $id("emb-status");
    if (s) { s.textContent = t; s.className = bad ? "emb-bad" : "dim"; }
  };
  const fail = (e) => { status(String(e?.message || e), true); toast(String(e?.message || e), true); };
  let chunkOffset = 0;
  let timer = 0;

  async function refreshService() {
    const svc = await req("/v1/rag/service");
    const box = $id("emb-service");
    box.replaceChildren();
    const head = el("div", svc.available ? "emb-ok" : "emb-bad",
      `${svc.service_name || "kono-router-embedding"} ${svc.available ? "✓ available" : "✗ unavailable"} · ${svc.mode || ""} · ${svc.model || ""} ${svc.dims ? svc.dims + "d" : ""}`);
    box.append(head);
    const meta = el("div", "dim", [
      svc.endpoint, svc.source,
      svc.last_ok_at ? `last ok ${svc.last_ok_at}` : "",
      svc.last_error ? `error: ${svc.last_error}` : "",
      svc.retry_after_ms ? `retry in ${Math.round(svc.retry_after_ms / 1000)}s` : "",
    ].filter(Boolean).join(" · "));
    box.append(meta);
    const links = el("div", "emb-row");
    for (const [label, href] of [["service dashboard", svc.root_url || svc.endpoint], ["health JSON", svc.health_url]]) {
      if (!href) continue;
      const a = el("a", "", label);
      a.href = href; a.target = "_blank"; a.rel = "noopener";
      links.append(a);
    }
    box.append(links);
    const c = svc.catchup || {};
    $id("emb-catchup").textContent =
      `remote catch-up: ${c.running ? "running" : "idle"} · scanned ${c.scanned ?? 0} · stale ${c.stale ?? 0} · re-embedded ${c.reembedded ?? 0}${c.model ? ` · model ${c.model}` : ""}${c.last_error ? ` · error ${c.last_error}` : ""}`;
    return svc;
  }

  async function refreshOverview() {
    const d = await req("/v1/rag/admin/overview", { admin: true });
    const stats = $id("emb-stats");
    stats.replaceChildren(...[
      ["indexes", d.totals?.collections ?? 0],
      ["embeddings", d.totals?.chunks ?? 0],
      ["docs", d.totals?.docs ?? 0],
      ["live-indexed files", d.live_indexed_files ?? 0],
      ["ingest queued", d.ingest?.queued ?? 0],
    ].map(([k, v]) => {
      const s = el("div", "emb-stat");
      s.append(el("b", "", String(v)), el("span", "dim", k));
      return s;
    }));
    const tbody = $id("emb-indexes-body");
    tbody.replaceChildren(...(d.collections ?? []).map((c) => {
      const tr = document.createElement("tr");
      const cells = [
        `${c.name} (${c.kind})`, String(c.chunks), String(c.docs), String(c.chars),
        (c.embed_models || []).map((m) => `${m.model}×${m.count}`).join(", ") || "—",
        (c.dims || []).map((x) => x.dims).join("/") || "—",
        c.newest_at || "—",
      ];
      for (const t of cells) tr.append(el("td", "", t));
      const actions = el("td", "emb-row");
      for (const [label, fn] of [
        ["embeddings", () => { $id("emb-coll").value = c.name; loadChunks(false); }],
        ["reindex", async () => {
          const r = await req(`/v1/rag/collections/${encodeURIComponent(c.name)}/reindex`, { method: "POST", admin: true, body: {} });
          toast(`reindexed ${c.name}: ${r.reembedded ?? 0} chunks`);
          refreshAll();
        }],
        ["delete", async () => {
          if (!confirm(`Delete index ${c.name} and its ${c.chunks} embeddings?`)) return;
          await req(`/v1/rag/collections/${encodeURIComponent(c.name)}`, { method: "DELETE", admin: true });
          toast(`deleted ${c.name}`);
          refreshAll();
        }],
      ]) {
        const b = el("button", "btn q", label);
        b.type = "button";
        b.addEventListener("click", () => fn().catch(fail));
        actions.append(b);
      }
      tr.append(actions);
      return tr;
    }));
  }

  async function refreshJobs() {
    const box = $id("emb-jobs");
    try {
      const d = await req("/v1/rag/jobs?limit=5", { admin: true });
      const jobs = d.jobs ?? [];
      box.replaceChildren(...(jobs.length ? jobs.map((j) => {
        const row = el("div", "emb-item",
          `backfill ${j.status} · ${j.chunks_added ?? 0} chunks · ${j.dupes_skipped ?? 0} dupes · job ${String(j.job_id).slice(0, 8)}${j.progress ? ` · ${j.progress.source} ${j.progress.scanned ?? 0}/${j.progress.listed ?? "?"}` : ""}`);
        const acts = el("div", "emb-row");
        const ctl = (label, kind) => {
          const b = el("button", "btn q", label);
          b.type = "button";
          b.addEventListener("click", async () => {
            try {
              if (kind === "resume") await req("/v1/rag/backfill", { method: "POST", admin: true, body: { resume_job_id: j.job_id } });
              else await req(`/v1/rag/jobs/${encodeURIComponent(j.job_id)}/${kind}`, { method: "POST", admin: true, body: {} });
              refreshAll();
            } catch (e) { fail(e); }
          });
          acts.append(b);
        };
        if (j.status === "running") { ctl("pause", "pause"); ctl("cancel", "cancel"); }
        if (j.status === "paused" || j.status === "failed") ctl("resume", "resume");
        if (j.status === "paused") ctl("cancel", "cancel");
        row.append(acts);
        return row;
      }) : [el("div", "dim", "no backfill jobs")]));
    } catch (e) {
      box.replaceChildren(el("div", "dim", `jobs unavailable: ${e?.message || e}`));
    }
  }

  async function loadChunks(append) {
    if (!append) chunkOffset = 0;
    status("loading embeddings…");
    const qs = new URLSearchParams({ limit: "50", offset: String(chunkOffset) });
    const coll = $id("emb-coll").value.trim();
    const q = $id("emb-chunk-q").value.trim();
    if (coll) qs.set("collection", coll);
    if (q) qs.set("q", q);
    const d = await req(`/v1/rag/admin/chunks?${qs}`, { admin: true });
    const cards = (d.chunks ?? []).map((c) => {
      const x = c.context ?? {};
      const ctxLine = [x.solution, x.project, x.path, x.filename, x.descriptor]
        .filter(Boolean).join(" › ");
      const neigh = [x.prev ? `‹ ${x.prev}` : "", x.next ? `› ${x.next}` : ""].filter(Boolean).join("\n");
      return el("div", "emb-item",
        `${ctxLine}${x.position ? ` · ${x.position}` : ""}\n${c.collection} · ${c.kind} · ${c.embed_model} ${c.dims}d · ${c.at ?? ""}\n${c.text}${neigh ? `\n${neigh}` : ""}\nvec[${(c.vec_preview || []).join(", ")}, …] ${c.vec_bytes}B · id ${c.id}`);
    });
    const box = $id("emb-chunks");
    if (append) box.append(...cards); else box.replaceChildren(...cards);
    chunkOffset += d.returned ?? 0;
    $id("emb-chunks-more").hidden = chunkOffset >= (d.total ?? 0);
    status(`${chunkOffset}/${d.total} embeddings`);
  }

  async function refreshAll() {
    status("refreshing…");
    try {
      await refreshService();
      await Promise.all([refreshOverview(), refreshJobs()]);
      status(`updated ${new Date().toLocaleTimeString()}`);
    } catch (e) { fail(e); }
  }

  $id("emb-refresh")?.addEventListener("click", refreshAll);
  $id("emb-auto")?.addEventListener("change", (e) => {
    clearInterval(timer); timer = 0;
    if (e.target.checked) timer = setInterval(() => { if (!root.hidden && !document.hidden) refreshAll(); }, 15000);
  });
  $id("emb-embed")?.addEventListener("click", async () => {
    const texts = $id("emb-texts").value.split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean).slice(0, 32);
    if (!texts.length) { toast("enter text (blank line separates batch items)", true); return; }
    status("embedding…");
    try {
      const d = await req("/v1/rag/admin/embed", { method: "POST", admin: true, body: { texts } });
      const cards = (d.embeddings ?? []).map((e) =>
        el("div", "emb-item", `#${e.index} · ${e.chars} chars · norm ${e.norm.toFixed(3)}\n[${e.vector.slice(0, 16).map((v) => v.toFixed(4)).join(", ")}, …]`));
      if (d.embeddings?.length >= 2) {
        const [a, b] = d.embeddings;
        const dot = a.vector.reduce((n, v, i) => n + v * (b.vector[i] ?? 0), 0);
        const cos = dot / ((a.norm || 1) * (b.norm || 1));
        cards.unshift(el("div", "emb-item", `cosine(#0,#1) = ${cos.toFixed(4)} · ${d.model} · ${d.dims}d`));
      }
      $id("emb-embed-results").replaceChildren(...cards);
      status(`${d.model} · ${d.dims}d · ${texts.length} embedded`);
      refreshService().catch(() => {});
    } catch (e) { fail(e); }
  });
  $id("emb-index-workspace")?.addEventListener("click", async () => {
    status("indexing workspace…");
    try {
      const d = await req("/v1/rag/admin/index-workspace", { method: "POST", admin: true, body: { force: $id("emb-force").checked } });
      status(`workspace: ${d.filesIndexed} files, +${d.indexed} chunks (${d.duplicatesSkipped} dupes, ${d.removed} stale removed)`);
      refreshAll();
    } catch (e) { fail(e); }
  });
  $id("emb-index-file")?.addEventListener("click", async () => {
    const path = $id("emb-file-path").value.trim();
    if (!path) { toast("enter a workspace file path", true); return; }
    status(`indexing ${path}…`);
    try {
      const d = await req("/v1/rag/admin/index-file", { method: "POST", admin: true, body: { path, force: $id("emb-force").checked } });
      status(`${path}: ${JSON.stringify(d)}`);
      refreshAll();
    } catch (e) { fail(e); }
  });
  $id("emb-backfill")?.addEventListener("click", async () => {
    const sources = [...root.querySelectorAll(".emb-bf-src:checked")].map((n) => n.value);
    if (!sources.length) { toast("pick a backfill source", true); return; }
    try {
      await req("/v1/rag/backfill", { method: "POST", admin: true, body: { sources } });
      toast("backfill started");
      refreshAll();
    } catch (e) { fail(e); }
  });
  $id("emb-chunks-load")?.addEventListener("click", () => loadChunks(false).catch(fail));
  $id("emb-chunks-more")?.addEventListener("click", () => loadChunks(true).catch(fail));
  $id("emb-search")?.addEventListener("click", async () => {
    const query = $id("emb-query").value.trim();
    if (!query) return;
    status("searching…");
    try {
      const d = await req("/v1/rag/search", { method: "POST", body: { collection: $id("emb-coll").value.trim() || "default", query, k: 10 } });
      const cards = (d.hits ?? []).map((h) => {
        const card = el("div", "emb-item",
          `${h.source}#${h.chunk} · score ${Number(h.score ?? 0).toFixed(2)}${h.similarity != null ? ` · cosine ${Number(h.similarity).toFixed(3)}` : ""}\n${h.text || ""}`);
        // Cube→sphere embedding image per result: fetch the stored
        // record's sphere points (admin) and swap the placeholder.
        if (h.id && h.collection && window.__embSphereImage) {
          const slot = el("div", "dim", "cube→sphere…");
          card.append(slot);
          req(`/v1/rag/admin/record?collection=${encodeURIComponent(h.collection)}&id=${encodeURIComponent(h.id)}`, { admin: true })
            .then((rec) => {
              slot.replaceWith(window.__embSphereImage(
                rec.vec?.sphere,
                `${h.collection}/${h.id} cube→sphere`,
              ));
            })
            .catch(() => { slot.textContent = "cube→sphere unavailable"; });
        }
        return card;
      });
      $id("emb-search-results").replaceChildren(...cards);
      status(`${d.hits?.length ?? 0} hits · ${d.embed_model || ""} · ${d.took_ms ?? 0}ms`);
    } catch (e) { fail(e); }
  });


  // Query tools + views + validity audit/cleanup card (injected so the
  // page gains the assortment without another markup pass).
  (function queryCard() {
    const wrap = root.querySelector(".emb-wrap") || root;
    const card = el("div", "emb-card");
    card.append(el("h2", "", "Query tools & views"));
    const row = el("div", "emb-row");
    const mode = document.createElement("select");
    mode.id = "emb-q-mode"; mode.setAttribute("aria-label", "Embedding query mode");
    for (const m of ["text","regex","descriptor","path","project","model","kind","facet","invalid","duplicates","stale-model","largest","newest","oldest","by-doc","neighbors","similar","group"]) {
      const o = document.createElement("option"); o.value = m; o.textContent = m; mode.append(o);
    }
    const groupBy = document.createElement("select");
    groupBy.id = "emb-q-group"; groupBy.setAttribute("aria-label", "Group by");
    for (const g of ["collection","model","kind","facet","project","solution","dims","doc"]) {
      const o = document.createElement("option"); o.value = g; o.textContent = `by ${g}`; groupBy.append(o);
    }
    const input = document.createElement("input");
    input.id = "emb-q-text"; input.size = 30;
    input.placeholder = "query / value / doc / chunk id";
    input.setAttribute("aria-label", "Embedding query text");
    const run = el("button", "btn q", "run query"); run.type = "button";
    const auditBtn = el("button", "btn q", "audit invalid"); auditBtn.type = "button";
    const cleanBtn = el("button", "btn q", "remove invalid"); cleanBtn.type = "button";
    const dedupeBtn = el("button", "btn q", "dedupe across indexes"); dedupeBtn.type = "button";
    row.append(mode, groupBy, input, run, auditBtn, cleanBtn, dedupeBtn);
    const views = el("div", "emb-row");
    for (const [label, m, g] of [
      ["by collection","group","collection"],["by model","group","model"],
      ["by project","group","project"],["by facet","group","facet"],
      ["invalid rows","invalid",""],["duplicates","duplicates",""],
      ["stale model","stale-model",""],["largest","largest",""],["newest","newest",""],
    ]) {
      const b = el("button", "btn q", label); b.type = "button";
      b.addEventListener("click", () => { mode.value = m; if (g) groupBy.value = g; runQuery().catch(fail); });
      views.append(b);
    }
    const out = el("div", "emb-list"); out.id = "emb-q-results";
    card.append(row, views, out);
    wrap.append(card);

    const show = (lines) => out.replaceChildren(...lines.map((t) => el("div", "emb-item", t)));
    async function runQuery() {
      const qs = new URLSearchParams({ mode: mode.value, limit: "50" });
      if (input.value.trim()) qs.set("q", input.value.trim());
      if (mode.value === "group") qs.set("group_by", groupBy.value);
      const coll = $id("emb-coll")?.value.trim();
      if (coll) qs.set("collection", coll);
      status(`query ${mode.value}…`);
      const d = await req(`/v1/rag/admin/query?${qs}`, { admin: true });
      if (d.groups) {
        show(d.groups.map((g) => `${g.key} · ${g.count} embeddings · ${g.chars} chars`));
        status(`${d.groups.length} groups · scanned ${d.scanned}`);
      } else {
        show((d.results ?? []).map((r) => {
          const x = r.context ?? {};
          const ctxLine = [x.solution, x.project, x.path, x.filename, x.descriptor].filter(Boolean).join(" › ");
          return `${ctxLine}\n${r.collection} · ${r.kind ?? ""}${r.facet ? ` · ${r.facet}` : ""} · ${r.embed_model ?? ""} ${r.dims ?? ""}d${r.score != null ? ` · score ${r.score}` : ""} · id ${r.id}\n${r.text}`;
        }));
        status(`${d.returned}/${d.total} · scanned ${d.scanned}`);
      }
    }
    run.addEventListener("click", () => runQuery().catch(fail));
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") runQuery().catch(fail); });
    const showAudit = (d, head) => {
      const a = d.audit ?? d;
      const lines = [`${head} · rows ${a.totals.rows} · valid ${a.totals.valid} · invalid ${a.totals.invalid} · invalid indexes ${(a.invalid_indexes ?? []).join(", ") || "none"}`];
      for (const c of a.collections ?? []) {
        if (c.invalid || c.invalid_index) {
          lines.push(`${c.name}: ${c.invalid}/${c.rows} invalid ${JSON.stringify(c.reasons)}${c.index_reasons?.length ? ` · index: ${c.index_reasons.join(", ")}` : ""}`);
        }
      }
      for (const r of (a.invalid_rows ?? []).slice(0, 50)) {
        lines.push(`✗ ${r.collection} ${r.id} · ${r.reasons.join(", ")} · ${r.doc ?? ""} ${r.descriptor ?? ""}`);
      }
      show(lines);
    };
    auditBtn.addEventListener("click", async () => {
      try { showAudit(await req("/v1/rag/admin/audit", { admin: true }), "audit"); }
      catch (e) { fail(e); }
    });
    cleanBtn.addEventListener("click", async () => {
      try {
        const dry = await req("/v1/rag/admin/cleanup", { method: "POST", admin: true, body: {} });
        if (!dry.would_remove_rows && !(dry.would_remove_indexes ?? []).length) {
          showAudit(dry, "nothing invalid to remove"); return;
        }
        if (!confirm(`Remove ${dry.would_remove_rows} invalid rows and indexes ${(dry.would_remove_indexes ?? []).join(", ") || "none"}?`)) {
          showAudit(dry, "dry run — nothing removed"); return;
        }
        const done = await req("/v1/rag/admin/cleanup", { method: "POST", admin: true, body: { apply: true } });
        showAudit(done, `removed ${done.removed_rows} rows, indexes ${(done.removed_indexes ?? []).join(", ") || "none"}`);
        refreshAll();
      } catch (e) { fail(e); }
    });
    dedupeBtn.addEventListener("click", async () => {
      try {
        const dry = await req("/v1/rag/admin/dedupe", { method: "POST", admin: true, body: {} });
        if (!dry.groups) { show(["no duplicates across indexes"]); return; }
        const lines = [`${dry.groups} duplicate groups · ${dry.duplicate_rows} rows across ${dry.collections.join(", ")} → shared index referenced by each`];
        for (const e of dry.examples ?? []) lines.push(`${e.collections.join(" + ")} · ${e.text_preview}`);
        if (!confirm(lines[0] + " — apply?")) { show(lines); return; }
        const done = await req("/v1/rag/admin/dedupe", { method: "POST", admin: true, body: { apply: true } });
        show([`deduped: ${done.shared_rows} shared rows, ${done.references} references from ${done.collections.join(", ")}`, ...lines]);
        refreshAll();
      } catch (e) { fail(e); }
    });
  })();

  if (typeof enter !== "undefined") enter.embeddings = refreshAll;
  if (typeof leave !== "undefined") leave.embeddings = () => { /* timer self-gates on visibility */ };
})();
