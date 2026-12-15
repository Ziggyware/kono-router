// Knowledge index (RAG) panel: collections, indexing and hybrid search
// over the REST surface in routes/rag.ts (which shares the tool-plane
// rag_index/rag_search/rag_collections implementations). Collections are
// scoped to the current session namespace like every other tool store.
(function ragPanel() {
  const root = document.querySelector("#rag-panel");
  if (!root) return;
  const $id = (id) => document.getElementById(id);
  const collInput = $id("rag-coll");
  const meta = $id("rag-meta");
  const collectionsBox = $id("rag-collections");
  const resultsBox = $id("rag-results");
  const coll = () => (collInput?.value || "default").trim() || "default";

  // The embedder model the server is currently using, learned from the
  // last search/index response. Collections embedded under a different
  // model score dense = -1 and can only pass the gate lexically — those
  // get a stale-model warning with a one-click reindex.
  let currentModel = "";
  const kindOf = (name) => name.startsWith("rag-") ? name.slice(4) : "custom";

  async function refreshModelWarning(collections) {
    const warn = $id("rag-model-warning");
    if (!warn) return;
    warn.replaceChildren();
    if (!currentModel) return;
    const stale = (collections || []).filter((c) => c.embed_model && c.embed_model !== currentModel);
    if (!stale.length) return;
    const span = document.createElement("span");
    span.textContent = `stale model in ${stale.map((c) => `${c.name} (${c.embed_model})`).join(", ")} — current model is ${currentModel}. `;
    warn.append(span);
    for (const c of stale) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn q";
      b.textContent = `reindex ${c.name}`;
      b.setAttribute("aria-label", `Reindex collection ${c.name} under the current model`);
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          const data = await req(`/v1/rag/collections/${encodeURIComponent(c.name)}/reindex`, { method: "POST", admin: true, body: {} });
          toast(`reindexed ${c.name}: ${data.reembedded ?? 0} chunks · ${data.dimension_mismatch_fixed ?? 0} mismatches fixed`);
          refreshCollections();
        } catch (e) { toast(String(e?.message || e), true); }
        b.disabled = false;
      });
      warn.append(b);
    }
  }

  async function refreshCollections() {
    try {
      const data = await req("/v1/rag/collections", { expect: "collections" });
      const list = Array.isArray(data.collections) ? data.collections : [];
      collectionsBox.replaceChildren(...list.map((c) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn q";
        b.textContent = `${c.name} · ${c.chunks ?? 0} chunks`;
        b.title = `${c.docs ?? 0} docs · ${c.embed_model || "hash-384"}`;
        b.addEventListener("click", () => { collInput.value = c.name; refreshCollections(); });
        return b;
      }));
      if (meta) meta.textContent = `${data.count ?? 0} collections · ${data.total_chunks ?? 0} chunks`;
      const current = list.find((c) => c.name === coll());
      if (current && meta) meta.textContent = `${current.name}: ${current.docs} docs · ${current.chunks} chunks · ${current.embed_model || "hash-384"}`;
      refreshModelWarning(list);
    } catch (e) {
      if (meta) meta.textContent = String(e?.message || e);
    }
  }

  // Backfill job row: POST starts an async job; poll the job endpoint
  // and render status + operator controls. Pause preserves the
  // checkpoint (chat gets the host, embedder unloaded server-side);
  // resume continues the unfinished source; cancel is terminal. The
  // latest job is rediscovered from GET /v1/rag/jobs when the panel
  // opens, so a job started before this page session (or before a
  // redeploy) can still be paused from here.
  let backfillTimer = 0;
  let backfillJobId = "";
  const TERMINAL = ["done", "failed", "cancelled"];

  function renderBackfillJob(job) {
    const status = $id("rag-backfill-status");
    const summary = $id("rag-backfill-summary");
    const pause = $id("rag-backfill-pause");
    const resume = $id("rag-backfill-resume");
    const cancel = $id("rag-backfill-cancel");
    const run = $id("rag-backfill");
    if (!job) {
      if (pause) pause.hidden = true;
      if (resume) resume.hidden = true;
      if (cancel) cancel.hidden = true;
      return;
    }
    backfillJobId = job.job_id || backfillJobId;
    const prog = job.progress;
    const progText = prog
      ? ` · ${prog.source} scanned ${prog.scanned ?? 0}${prog.listed ? `/${prog.listed}` : ""} · ${job.chunks_added ?? 0} chunks${prog.yielding_to_chat ? " · yielded to chat" : ""}${prog.memory_mb ? ` · ${prog.memory_mb} MB` : ""}`
      : ` · ${job.chunks_added ?? 0} chunks`;
    if (status) status.textContent = `backfill ${job.status}${progText} · job ${String(backfillJobId).slice(0, 8)}`;
    if (pause) pause.hidden = job.status !== "running";
    if (resume) resume.hidden = !(job.status === "paused" || job.status === "failed");
    if (cancel) cancel.hidden = !(job.status === "running" || job.status === "paused");
    if (run) run.disabled = job.status === "running";
    if (summary && TERMINAL.includes(job.status)) {
      const perSource = Object.entries(job.per_source || {})
        .map(([src, st]) => `${src}: ${st?.indexed ?? 0}/${st?.scanned ?? 0} indexed/scanned, ${st?.dupes ?? 0} dupes`).join(" · ");
      summary.textContent = `backfill ${job.status} · ${job.chunks_added ?? 0} chunks · ${job.dupes_skipped ?? 0} dupes · model ${job.embed_model || "unknown"}${perSource ? ` — ${perSource}` : ""}${job.errors?.length ? ` · ${job.errors.length} errors (see job ${backfillJobId})` : ""}`;
    }
  }

  function stopBackfillPolling() {
    if (backfillTimer) clearInterval(backfillTimer);
    backfillTimer = 0;
  }

  function pollBackfillJob() {
    stopBackfillPolling();
    const tick = async () => {
      if (!backfillJobId) return;
      try {
        const job = await req(`/v1/rag/jobs/${encodeURIComponent(backfillJobId)}`, { admin: true });
        renderBackfillJob(job);
        if (TERMINAL.includes(job.status)) {
          stopBackfillPolling();
          refreshCollections();
        }
      } catch (e) {
        stopBackfillPolling();
        toast(String(e?.message || e), true);
      }
    };
    backfillTimer = setInterval(tick, 15000); // 4 req/min for a progress row (was 12/min at 5s)
    tick();
  }

  async function refreshBackfillJob() {
    try {
      const data = await req("/v1/rag/jobs?limit=1", { admin: true });
      const job = Array.isArray(data.jobs) ? data.jobs[0] : null;
      if (!job) { renderBackfillJob(null); return; }
      renderBackfillJob(job);
      if (job.status === "running" || job.status === "paused") pollBackfillJob();
    } catch {
      // Admin credential not set yet: the job row stays empty until
      // the operator configures it; run backfill surfaces the error.
      renderBackfillJob(null);
    }
  }

  async function runBackfill() {
    const sources = [...document.querySelectorAll(".rag-bf-src:checked")].map((el) => el.value);
    if (!sources.length) { toast("pick at least one backfill source", true); return; }
    const summary = $id("rag-backfill-summary");
    if (summary) summary.textContent = "";
    try {
      const started = await req("/v1/rag/backfill", { method: "POST", admin: true, body: { sources } });
      if (!started.job_id) throw new Error("backfill did not return a job_id");
      backfillJobId = started.job_id;
      renderBackfillJob({ job_id: backfillJobId, status: "running", chunks_added: 0 });
      pollBackfillJob();
    } catch (e) {
      toast(String(e?.message || e), true);
    }
  }
  $id("rag-backfill")?.addEventListener("click", runBackfill);

  async function controlBackfill(kind) {
    if (!backfillJobId) return;
    try {
      const job = await req(`/v1/rag/jobs/${encodeURIComponent(backfillJobId)}/${kind}`, { method: "POST", admin: true, body: {} });
      renderBackfillJob(job);
      toast(`backfill ${job.status}`);
      if (TERMINAL.includes(job.status)) stopBackfillPolling();
      else pollBackfillJob();
    } catch (e) {
      toast(String(e?.message || e), true);
    }
  }
  $id("rag-backfill-pause")?.addEventListener("click", () => controlBackfill("pause"));
  $id("rag-backfill-cancel")?.addEventListener("click", () => controlBackfill("cancel"));
  $id("rag-backfill-resume")?.addEventListener("click", async () => {
    if (!backfillJobId) return;
    try {
      const started = await req("/v1/rag/backfill", { method: "POST", admin: true, body: { resume_job_id: backfillJobId } });
      renderBackfillJob({ job_id: backfillJobId, status: started.status || "running", chunks_added: 0 });
      pollBackfillJob();
    } catch (e) {
      toast(String(e?.message || e), true);
    }
  });

  // --- embedding service availability + manual/admin actions --------------
  async function refreshService() {
    const label = $id("rag-service");
    const rootLink = $id("rag-service-root");
    const healthLink = $id("rag-service-health");
    const metaEl = $id("rag-service-meta");
    try {
      const health = typeof konoHealth === "function"
        ? await konoHealth({ force: true }).catch(() => null)
        : null;
      const svc = health?.embeddings ?? await req("/v1/rag/service");
      const fmt = typeof embedHealthText === "function"
        ? embedHealthText({ embeddings: svc })
        : { text: `embed ${svc.mode}`, ok: svc.available, href: svc.endpoint ? `${String(svc.endpoint).replace(/\/+$/, "")}/health` : svc.health_url, rootHref: svc.endpoint || svc.root_url, title: "" };
      if (label) {
        label.textContent = `embedding service: ${fmt.text.replace(/^embed /, "")}`;
        label.title = fmt.title || "";
        label.style.color = fmt.ok === false ? "var(--err, #e5534b)" : "";
      }
      if (rootLink) {
        rootLink.hidden = !fmt.rootHref;
        if (fmt.rootHref) rootLink.href = fmt.rootHref;
      }
      if (healthLink) {
        healthLink.hidden = !fmt.href;
        if (fmt.href) healthLink.href = fmt.href;
      }
      if (metaEl) {
        metaEl.textContent = [
          svc.source,
          svc.last_ok_at ? `last ok ${svc.last_ok_at}` : "",
          svc.last_error ? `error: ${svc.last_error}` : "",
        ].filter(Boolean).join(" · ");
      }
      if (svc.model) currentModel = svc.model;
    } catch (e) {
      if (label) label.textContent = `embedding service: ${String(e?.message || e)}`;
    }
  }
  $id("rag-service-refresh")?.addEventListener("click", refreshService);

  const adminStatus = (t) => { const el = $id("rag-admin-status"); if (el) el.textContent = t; };
  const adminCard = (head, body) => {
    const card = document.createElement("div");
    card.className = "card";
    card.style.padding = "4px";
    const h = document.createElement("div");
    h.className = "dim";
    h.textContent = head;
    const b = document.createElement("div");
    b.style.whiteSpace = "pre-wrap";
    b.textContent = body;
    card.append(h, b);
    return card;
  };

  $id("rag-embed-manual")?.addEventListener("click", async () => {
    const text = $id("rag-text")?.value.trim() || "";
    if (!text) { toast("paste text to embed first", true); return; }
    adminStatus("embedding…");
    try {
      const data = await req("/v1/rag/admin/embed", { method: "POST", admin: true, body: { text } });
      const e = data.embeddings?.[0];
      adminStatus(`${data.model} · ${data.dims}d · norm ${(e?.norm ?? 0).toFixed(3)}`);
      $id("rag-admin-results")?.replaceChildren(adminCard(
        `${data.model} · ${data.dims} dims · ${e?.chars ?? 0} chars`,
        `[${(e?.vector ?? []).slice(0, 16).map((v) => v.toFixed(4)).join(", ")}, …]`,
      ));
      refreshService();
    } catch (err) { adminStatus(""); toast(String(err?.message || err), true); }
  });

  $id("rag-index-workspace")?.addEventListener("click", async () => {
    adminStatus("indexing workspace…");
    try {
      const d = await req("/v1/rag/admin/index-workspace", { method: "POST", admin: true, body: {} });
      adminStatus(`workspace: ${d.filesIndexed} files indexed, ${d.filesSkipped} skipped, +${d.indexed} chunks (${d.duplicatesSkipped} dupes, ${d.removed} stale removed)`);
      refreshCollections();
    } catch (err) { adminStatus(""); toast(String(err?.message || err), true); }
  });

  $id("rag-admin-overview")?.addEventListener("click", async () => {
    adminStatus("loading indexes…");
    try {
      const d = await req("/v1/rag/admin/overview", { admin: true });
      adminStatus(`${d.totals.collections} indexes · ${d.totals.chunks} embeddings · ${d.totals.docs} docs · ${d.live_indexed_files} live-indexed files · queue ${d.ingest.queued}`);
      $id("rag-admin-results")?.replaceChildren(...(d.collections ?? []).map((c) => adminCard(
        `${c.name} (${c.kind}) · ${c.chunks} embeddings · ${c.docs} docs · ${c.chars} chars`,
        `${c.embed_models.map((m) => `${m.model}×${m.count}`).join(", ") || "—"} · dims ${c.dims.map((x) => x.dims).join("/") || "—"} · newest ${c.newest_at ?? "—"}`,
      )));
      refreshService();
    } catch (err) { adminStatus(""); toast(String(err?.message || err), true); }
  });

  let chunkOffset = 0;
  async function loadChunks(append) {
    if (!append) chunkOffset = 0;
    adminStatus("loading embeddings…");
    try {
      const collName = coll();
      const qs = new URLSearchParams({ limit: "50", offset: String(chunkOffset) });
      if (collName && collName !== "default") qs.set("collection", collName);
      const d = await req(`/v1/rag/admin/chunks?${qs}`, { admin: true });
      const cards = (d.chunks ?? []).map((c) => adminCard(
        `${c.collection} · ${c.kind} · ${c.doc ?? c.source ?? ""} · ${c.embed_model} ${c.dims}d · ${c.at ?? ""}`,
        `${c.text}\nvec[${c.vec_preview.join(", ")}, …] ${c.vec_bytes}B · id ${c.id}`,
      ));
      const box = $id("rag-admin-results");
      if (box) {
        if (append) box.append(...cards);
        else box.replaceChildren(...cards);
      }
      chunkOffset += d.returned ?? 0;
      const more = $id("rag-admin-more");
      if (more) more.hidden = chunkOffset >= (d.total ?? 0);
      adminStatus(`${chunkOffset}/${d.total} embeddings`);
    } catch (err) { adminStatus(""); toast(String(err?.message || err), true); }
  }
  $id("rag-admin-chunks")?.addEventListener("click", () => loadChunks(false));
  $id("rag-admin-more")?.addEventListener("click", () => loadChunks(true));

  $id("rag-refresh")?.addEventListener("click", refreshCollections);
  document.querySelector("#rag-panel-details")?.addEventListener("toggle", (e) => {
    if (e.target.open) { refreshService(); refreshCollections(); refreshBackfillJob(); }
  });

  $id("rag-delete")?.addEventListener("click", async () => {
    const name = coll();
    try {
      const data = await req(`/v1/rag/collections/${encodeURIComponent(name)}`, { method: "DELETE", admin: true });
      toast(`collection "${name}" deleted (${data.deleted_chunks ?? 0} chunks)`);
      resultsBox.replaceChildren();
      refreshCollections();
    } catch (e) { toast(String(e?.message || e), true); }
  });

  $id("rag-index")?.addEventListener("click", async () => {
    const status = $id("rag-index-status");
    const text = $id("rag-text")?.value.trim() || "";
    const url = $id("rag-url")?.value.trim() || "";
    const docs = text ? [{ text, source: "dashboard" }] : [];
    const urls = url ? [url] : [];
    if (!docs.length && !urls.length) { toast("paste text or a URL first", true); return; }
    if (status) status.textContent = "indexing…";
    try {
      const data = await req("/v1/rag/index", { method: "POST", body: { collection: coll(), docs, urls } });
      if (data.embed_model) currentModel = data.embed_model;
      if (status) status.textContent = `+${data.chunks_added ?? 0} chunks (${data.duplicates_skipped ?? 0} dupes) · ${data.embed_model || "hash-384"}`;
      refreshCollections();
    } catch (e) {
      if (status) status.textContent = "";
      toast(String(e?.message || e), true);
    }
  });

  async function search() {
    const query = $id("rag-query")?.value.trim() || "";
    if (!query) return;
    const searchMeta = $id("rag-search-meta");
    if (searchMeta) searchMeta.textContent = "searching…";
    try {
      const data = await req("/v1/rag/search", { method: "POST", body: { collection: coll(), query, k: 8 } });
      if (data.embed_model) currentModel = data.embed_model;
      if (searchMeta) searchMeta.textContent = `${data.hits?.length ?? 0} hits · ${data.embed_model || "hash-384"} · ${data.took_ms ?? 0}ms`;
      resultsBox.replaceChildren(...(data.hits ?? []).map((h) => {
        const card = document.createElement("div");
        card.className = "card";
        card.style.padding = "10px 12px";
        const head = document.createElement("div");
        head.className = "dim";
        head.style.marginBottom = "4px";
        // Kind badge from the searched collection; the score is a
        // relevance score rounded to 2 decimals, never a probability.
        // No link is rendered: the single-collection endpoint carries
        // no links field (searchRagKinds hits do, via chunk.links).
        head.textContent = `[${kindOf(coll())}] ${h.source}#${h.chunk} · score ${Number(h.score ?? 0).toFixed(2)}`;
        const body = document.createElement("div");
        body.style.whiteSpace = "pre-wrap";
        body.textContent = h.text || "";
        card.append(head, body);
        return card;
      }));
      if (!data.hits?.length) {
        const empty = document.createElement("p");
        empty.className = "dim";
        empty.textContent = data.message || "no hits";
        resultsBox.append(empty);
      }
    } catch (e) {
      if (searchMeta) searchMeta.textContent = "";
      toast(String(e?.message || e), true);
    }
  }
  $id("rag-search")?.addEventListener("click", search);
  $id("rag-query")?.addEventListener("keydown", (e) => { if (e.key === "Enter") search(); });
  $id("rag-text")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) $id("rag-index")?.click();
  });
})();
