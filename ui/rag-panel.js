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
      const data = await req("/v1/rag/collections");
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

  // Backfill: POST starts an async job; poll the job endpoint until it
  // is done/failed and render the last-run summary (files, chunks,
  // dupes, model, duration) — never a raw JSON blob.
  let backfillTimer = 0;
  async function runBackfill() {
    const btn = $id("rag-backfill");
    const status = $id("rag-backfill-status");
    const summary = $id("rag-backfill-summary");
    const sources = [...document.querySelectorAll(".rag-bf-src:checked")].map((el) => el.value);
    if (!sources.length) { toast("pick at least one backfill source", true); return; }
    if (btn) btn.disabled = true;
    if (summary) summary.textContent = "";
    try {
      const started = await req("/v1/rag/backfill", { method: "POST", admin: true, body: { sources } });
      const jobId = started.job_id;
      if (!jobId) throw new Error("backfill did not return a job_id");
      const t0 = Date.now();
      if (status) status.textContent = "backfill running…";
      await new Promise((resolve) => {
        backfillTimer = setInterval(async () => {
          try {
            const job = await req(`/v1/rag/jobs/${encodeURIComponent(jobId)}`);
            const doneSources = Object.entries(job.per_source || {})
              .map(([s, st]) => `${s} ${st?.indexed ?? 0}/${st?.scanned ?? 0}`).join(" · ");
            if (status) status.textContent = `backfill ${job.status}… ${Math.round((Date.now() - t0) / 1000)}s${doneSources ? ` · ${doneSources}` : ""}`;
            if (job.status === "done" || job.status === "failed") {
              clearInterval(backfillTimer);
              if (summary) {
                const secs = job.started_at && job.finished_at
                  ? ((new Date(job.finished_at) - new Date(job.started_at)) / 1000).toFixed(1)
                  : ((Date.now() - t0) / 1000).toFixed(1);
                const perSource = Object.entries(job.per_source || {})
                  .map(([s, st]) => `${s}: ${st?.files_indexed ?? st?.indexed ?? 0} files/chunks, ${st?.dupes ?? 0} dupes`).join(" · ");
                summary.textContent = `${job.status === "done" ? "backfill done" : "backfill failed"} in ${secs}s · ${job.files_indexed ?? 0} files · ${job.chunks_added ?? 0} chunks · ${job.dupes_skipped ?? 0} dupes · model ${job.embed_model || "unknown"}${perSource ? ` — ${perSource}` : ""}${(job.errors?.length) ? ` · ${job.errors.length} errors (see job ${jobId})` : ""}`;
              }
              refreshCollections();
              resolve();
            }
          } catch (e) {
            clearInterval(backfillTimer);
            if (status) status.textContent = "";
            toast(String(e?.message || e), true);
            resolve();
          }
        }, 2000);
      });
    } catch (e) {
      if (status) status.textContent = "";
      toast(String(e?.message || e), true);
    }
    if (btn) btn.disabled = false;
  }
  $id("rag-backfill")?.addEventListener("click", runBackfill);

  $id("rag-refresh")?.addEventListener("click", refreshCollections);
  document.querySelector("#rag-panel-details")?.addEventListener("toggle", (e) => {
    if (e.target.open) refreshCollections();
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
