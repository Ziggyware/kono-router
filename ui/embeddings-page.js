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

  // Complex vector-space & spectral math engine (Float64 scratchpads, zero deps).
  function analyzeBatchMath(embeddings) {
    const N = embeddings.length;
    const D = embeddings[0]?.vector?.length || 0;
    if (!N || !D) return null;
    const vecs = embeddings.map((e) => Float64Array.from(e.vector));
    const norms = vecs.map((v) => {
      let s = 0;
      for (let i = 0; i < D; i++) s += v[i] * v[i];
      return Math.sqrt(s);
    });
    const l1Norms = vecs.map((v) => {
      let s = 0;
      for (let i = 0; i < D; i++) s += Math.abs(v[i]);
      return s;
    });
    const linfNorms = vecs.map((v) => {
      let m = 0;
      for (let i = 0; i < D; i++) { const a = Math.abs(v[i]); if (a > m) m = a; }
      return m;
    });
    const unit = vecs.map((v, idx) => {
      const inv = norms[idx] > 1e-12 ? 1 / norms[idx] : 0;
      const u = new Float64Array(D);
      for (let i = 0; i < D; i++) u[i] = v[i] * inv;
      return u;
    });

    // Centroid & radial shell statistics
    const meanVec = new Float64Array(D);
    for (let n = 0; n < N; n++) for (let d = 0; d < D; d++) meanVec[d] += vecs[n][d] / N;
    let centroidNorm = 0;
    for (let d = 0; d < D; d++) centroidNorm += meanVec[d] * meanVec[d];
    centroidNorm = Math.sqrt(centroidNorm);
    const meanL2 = norms.reduce((a, b) => a + b, 0) / N;
    const stdL2 = Math.sqrt(norms.reduce((a, b) => a + (b - meanL2) ** 2, 0) / N);
    const meanL1 = l1Norms.reduce((a, b) => a + b, 0) / N;
    const meanLinf = linfNorms.reduce((a, b) => a + b, 0) / N;

    // Pairwise cosine similarity S_ij, geodesic angle theta_ij = arccos(S_ij), and Jensen-Shannon divergence D_JS
    const probs = vecs.map((v) => {
      let maxV = -Infinity;
      for (let d = 0; d < D; d++) if (v[d] > maxV) maxV = v[d];
      const p = new Float64Array(D);
      let sum = 0;
      for (let d = 0; d < D; d++) { p[d] = Math.exp(v[d] - maxV); sum += p[d]; }
      for (let d = 0; d < D; d++) p[d] /= sum;
      return p;
    });
    const shannonEntropies = probs.map((p) => {
      let h = 0;
      for (let d = 0; d < D; d++) if (p[d] > 1e-15) h -= p[d] * Math.log2(p[d]);
      return h;
    });
    const cosMat = Array.from({ length: N }, () => new Float64Array(N));
    const geoMat = Array.from({ length: N }, () => new Float64Array(N));
    const jsdMat = Array.from({ length: N }, () => new Float64Array(N));
    let pairCosSum = 0, pairGeoSum = 0, pairJsdSum = 0, pairCount = 0;
    for (let i = 0; i < N; i++) {
      cosMat[i][i] = 1;
      for (let j = i + 1; j < N; j++) {
        let dot = 0;
        for (let d = 0; d < D; d++) dot += unit[i][d] * unit[j][d];
        const c = Math.max(-1, Math.min(1, dot));
        const theta = Math.acos(c);
        let jsd = 0;
        for (let d = 0; d < D; d++) {
          const m = 0.5 * (probs[i][d] + probs[j][d]);
          if (probs[i][d] > 1e-15) jsd += 0.5 * probs[i][d] * Math.log2(probs[i][d] / m);
          if (probs[j][d] > 1e-15) jsd += 0.5 * probs[j][d] * Math.log2(probs[j][d] / m);
        }
        cosMat[i][j] = cosMat[j][i] = c;
        geoMat[i][j] = geoMat[j][i] = theta;
        jsdMat[i][j] = jsdMat[j][i] = Math.max(0, jsd);
        pairCosSum += c; pairGeoSum += theta; pairJsdSum += Math.max(0, jsd); pairCount++;
      }
    }

    // Centered covariance C = (1/N) X_c^T X_c via power iteration + Hotelling deflation
    const centered = vecs.map((v) => {
      const c = new Float64Array(D);
      for (let d = 0; d < D; d++) c[d] = v[d] - meanVec[d];
      return c;
    });
    const kMax = Math.min(6, N, D);
    const eigVals = [];
    const eigVecs = [];
    const work = centered.map((r) => Float64Array.from(r));
    for (let k = 0; k < kMax; k++) {
      const v = new Float64Array(D);
      for (let d = 0; d < D; d++) v[d] = Math.sin((k + 1) * (d + 1) * 0.61803398875);
      let vn = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      for (let d = 0; d < D; d++) v[d] /= vn;
      let lambda = 0;
      for (let it = 0; it < 24; it++) {
        const next = new Float64Array(D);
        for (let n = 0; n < N; n++) {
          let proj = 0;
          for (let d = 0; d < D; d++) proj += work[n][d] * v[d];
          for (let d = 0; d < D; d++) next[d] += (proj * work[n][d]) / N;
        }
        lambda = Math.sqrt(next.reduce((s, x) => s + x * x, 0));
        if (lambda < 1e-14) break;
        for (let d = 0; d < D; d++) v[d] = next[d] / lambda;
      }
      if (lambda < 1e-14) break;
      eigVals.push(lambda);
      eigVecs.push(v);
      for (let n = 0; n < N; n++) {
        let proj = 0;
        for (let d = 0; d < D; d++) proj += work[n][d] * v[d];
        for (let d = 0; d < D; d++) work[n][d] -= proj * v[d];
      }
    }
    const eigSum = eigVals.reduce((a, b) => a + b, 0);
    const eigSqSum = eigVals.reduce((a, b) => a + b * b, 0);
    const participationRatio = eigSqSum > 1e-18 ? (eigSum * eigSum) / eigSqSum : 1;
    const spectralEntropy = eigSum > 1e-18
      ? eigVals.reduce((h, l) => { const p = l / eigSum; return p > 1e-15 ? h - p * Math.log(p) : h; }, 0)
      : 0;

    // Mu & Viswanath partition isotropy I(X) = min_u Z(u) / max_u Z(u) over deterministic unit directions
    let zMin = Infinity, zMax = -Infinity;
    const dir = new Float64Array(D);
    for (let m = 0; m < 32; m++) {
      let dn = 0;
      for (let d = 0; d < D; d++) {
        const g = Math.sin((m + 1) * 12.9898 + (d + 1) * 78.233);
        dir[d] = g; dn += g * g;
      }
      dn = Math.sqrt(dn) || 1;
      for (let d = 0; d < D; d++) dir[d] /= dn;
      let z = 0;
      for (let n = 0; n < N; n++) {
        let dot = 0;
        for (let d = 0; d < D; d++) dot += unit[n][d] * dir[d];
        z += Math.exp(dot);
      }
      if (z < zMin) zMin = z;
      if (z > zMax) zMax = z;
    }
    const isotropy = zMax > 0 ? zMin / zMax : 1;

    // 2D PCA coordinates for phase-space projection
    const coords = centered.map((c) => {
      const x = eigVecs[0] ? c.reduce((s, v, d) => s + v * eigVecs[0][d], 0) : 0;
      const y = eigVecs[1] ? c.reduce((s, v, d) => s + v * eigVecs[1][d], 0) : 0;
      return [x, y];
    });

    return {
      N, D, norms, l1Norms, linfNorms, meanL2, stdL2, meanL1, meanLinf, centroidNorm,
      shannonEntropies, cosMat, geoMat, jsdMat,
      meanCos: pairCount ? pairCosSum / pairCount : 1,
      meanGeo: pairCount ? pairGeoSum / pairCount : 0,
      meanJsd: pairCount ? pairJsdSum / pairCount : 0,
      eigVals, eigSum, participationRatio, spectralEntropy, isotropy, coords,
    };
  }

  function renderBatchMathPanel(math, model, dims) {
    const panel = el("div", "emb-math");
    const eq = el("div", "emb-math-eq",
      `C = (1/N) X_c^T X_c   |   D_eff = (Σλ_i)^2 / Σλ_i^2 = ${math.participationRatio.toFixed(3)}   |   H_spec = -Σ p_i ln p_i = ${math.spectralEntropy.toFixed(4)} nat   |   I(X) = min Z(u)/max Z(u) = ${math.isotropy.toFixed(4)}`);
    panel.append(eq);

    const grid = el("div", "emb-math-grid");
    const metrics = [
      ["Manifold Isotropy I(X)", math.isotropy.toFixed(4), "Mu–Viswanath partition ratio"],
      ["Participation Ratio D_eff", `${math.participationRatio.toFixed(2)} / ${dims}`, "effective spectral rank"],
      ["Von Neumann Entropy H_spec", `${math.spectralEntropy.toFixed(4)} nat`, `max ln(k)=${Math.log(Math.max(1, math.eigVals.length)).toFixed(3)}`],
      ["Radial Shell μ(‖x‖₂) ± σ", `${math.meanL2.toFixed(4)} ± ${math.stdL2.toFixed(4)}`, `centroid ‖μ‖₂=${math.centroidNorm.toFixed(4)}`],
      ["Mean ℓ₁ / ℓ∞ Norms", `${math.meanL1.toFixed(2)} / ${math.meanLinf.toFixed(4)}`, `sparsity ratio ℓ₁/ℓ₂=${(math.meanL1 / (math.meanL2 || 1)).toFixed(2)}`],
      ["Mean Softmax Entropy H(P)", `${(math.shannonEntropies.reduce((a, b) => a + b, 0) / math.N).toFixed(3)} bits`, `uniform max=${Math.log2(dims).toFixed(2)} bits`],
      ["Mean Geodesic θ_ij", `${math.meanGeo.toFixed(4)} rad`, `${(math.meanGeo * 180 / Math.PI).toFixed(2)}° · cos=${math.meanCos.toFixed(4)}`],
      ["Mean Jensen-Shannon D_JS", `${math.meanJsd.toFixed(5)} bits`, `${model} · ${dims}d · N=${math.N}`],
    ];
    for (const [k, v, sub] of metrics) {
      const cell = el("div", "emb-math-cell");
      cell.append(el("span", "k", k), el("span", "v", v), el("span", "sub", sub));
      grid.append(cell);
    }
    panel.append(grid);

    // Spectral scree + 2D PCA manifold projection canvas
    const fig = el("figure", "emb-viz");
    const cv = document.createElement("canvas");
    cv.width = 576; cv.height = 180;
    const g = cv.getContext("2d");
    g.fillStyle = "#0b111a"; g.fillRect(0, 0, 576, 180);
    g.strokeStyle = "#1e293b"; g.strokeRect(0.5, 0.5, 280, 179); g.strokeRect(288.5, 0.5, 287, 179);
    g.fillStyle = "#94a3b8"; g.font = "10px monospace";
    g.fillText("Covariance Eigenspectrum λ_k", 8, 13);
    g.fillText("2D PCA Manifold Projection (PC1 × PC2)", 296, 13);
    const maxLam = Math.max(1e-12, ...(math.eigVals.length ? math.eigVals : [1]));
    const bw = 256 / Math.max(1, math.eigVals.length);
    math.eigVals.forEach((lam, i) => {
      const bh = (lam / maxLam) * 130;
      g.fillStyle = i === 0 ? "#38bdf8" : "#2dd4bf";
      g.fillRect(12 + i * bw, 156 - bh, Math.max(6, bw - 6), bh);
      g.fillStyle = "#cbd5e1";
      g.fillText(`λ${i + 1}`, 12 + i * bw, 170);
      g.fillText(lam.toExponential(1), 12 + i * bw, Math.max(24, 152 - bh));
    });
    const maxCoord = Math.max(1e-6, ...math.coords.flatMap(([x, y]) => [Math.abs(x), Math.abs(y)]));
    const cx = 432, cy = 96, rad = 64;
    g.strokeStyle = "#334155"; g.beginPath();
    g.moveTo(cx - rad, cy); g.lineTo(cx + rad, cy);
    g.moveTo(cx, cy - rad); g.lineTo(cx, cy + rad); g.stroke();
    math.coords.forEach(([x, y], idx) => {
      const px = cx + (x / maxCoord) * (rad - 8);
      const py = cy - (y / maxCoord) * (rad - 8);
      g.fillStyle = idx === 0 ? "#facc15" : "#2dd4bf";
      g.beginPath(); g.arc(px, py, 4, 0, Math.PI * 2); g.fill();
      g.fillStyle = "#e2e8f0"; g.fillText(`#${idx}`, px + 6, py + 3);
    });
    const cap = el("figcaption", "dim", "Eigenspectrum & centered PCA phase projection ");
    const dl = el("button", "btn q", "PNG"); dl.type = "button";
    dl.addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = cv.toDataURL("image/png"); a.download = "embedding-pca-spectrum.png"; a.click();
    });
    cap.append(dl); fig.append(cv, cap); panel.append(fig);

    if (math.N >= 2) {
      const tbl = document.createElement("table");
      tbl.className = "emb-math-matrix";
      const hdr = document.createElement("tr");
      hdr.append(el("th", "", "Pair (i,j)"), el("th", "", "cos(x_i,x_j)"), el("th", "", "θ_ij (rad)"), el("th", "", "‖x_i-x_j‖₂"), el("th", "", "D_JS(P_i‖P_j)"));
      tbl.append(hdr);
      for (let i = 0; i < math.N; i++) {
        for (let j = i + 1; j < math.N; j++) {
          const euclid = Math.sqrt(Math.max(0, math.norms[i] ** 2 + math.norms[j] ** 2 - 2 * math.norms[i] * math.norms[j] * math.cosMat[i][j]));
          const tr = document.createElement("tr");
          tr.append(
            el("td", "", `#${i} ↔ #${j}`),
            el("td", "", math.cosMat[i][j].toFixed(5)),
            el("td", "", math.geoMat[i][j].toFixed(5)),
            el("td", "", euclid.toFixed(5)),
            el("td", "", math.jsdMat[i][j].toFixed(6)),
          );
          tbl.append(tr);
        }
      }
      panel.append(tbl);
    }
    return panel;
  }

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
      const math = analyzeBatchMath(d.embeddings ?? []);
      const cards = (d.embeddings ?? []).map((e, idx) => {
        const hBits = math ? math.shannonEntropies[idx].toFixed(3) : "—";
        const l1 = math ? math.l1Norms[idx].toFixed(2) : "—";
        return el("div", "emb-item", `#${e.index} · ${e.chars} chars · ‖x‖₂=${e.norm.toFixed(4)} · ‖x‖₁=${l1} · H(P)=${hBits}b\n[${e.vector.slice(0, 16).map((v) => v.toFixed(4)).join(", ")}, …]`);
      });
      if (math) {
        cards.unshift(renderBatchMathPanel(math, d.model, d.dims));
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
