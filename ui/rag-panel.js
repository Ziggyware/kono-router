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
    } catch (e) {
      if (meta) meta.textContent = String(e?.message || e);
    }
  }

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
      if (searchMeta) searchMeta.textContent = `${data.hits?.length ?? 0} hits · ${data.embed_model || "hash-384"} · ${data.took_ms ?? 0}ms`;
      resultsBox.replaceChildren(...(data.hits ?? []).map((h) => {
        const card = document.createElement("div");
        card.className = "card";
        card.style.padding = "10px 12px";
        const head = document.createElement("div");
        head.className = "dim";
        head.style.marginBottom = "4px";
        head.textContent = `${h.source}#${h.chunk} · score ${h.score}`;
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
