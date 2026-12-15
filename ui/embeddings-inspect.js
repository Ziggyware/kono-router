// Embeddings page: duplicate entries, raw record inspector, and
// key-slice image visualizations. Split from embeddings-page.js for
// the file-size ceiling; self-contained over the same admin routes.
(function embeddingsInspect() {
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
// Visualizations are canvas images drawn from the server's key
// slices (series/peaks/slices/histogram/top dims); each is
// downloadable as PNG. Signed values: teal positive, rose negative.
  const wrap = root.querySelector(".emb-wrap") || root;
  const card = el("div", "emb-card");
  card.append(el("h2", "", "Duplicate entries & record inspector"));
  const row = el("div", "emb-row");
  const dupBtn = el("button", "btn q", "load duplicates"); dupBtn.type = "button";
  const collIn = document.createElement("input");
  collIn.id = "emb-insp-coll"; collIn.size = 16; collIn.placeholder = "collection";
  collIn.setAttribute("aria-label", "Record collection");
  const idIn = document.createElement("input");
  idIn.id = "emb-insp-id"; idIn.size = 28; idIn.placeholder = "record id";
  idIn.setAttribute("aria-label", "Record id");
  const inspBtn = el("button", "btn q", "inspect raw record"); inspBtn.type = "button";
  row.append(dupBtn, collIn, idIn, inspBtn);
  const dupOut = el("div", "emb-list"); dupOut.id = "emb-duplicates";
  const recOut = el("div", "emb-list"); recOut.id = "emb-record";
  card.append(row, dupOut, recOut);
  wrap.append(card);

  const color = (v, peak) => {
    const t = Math.min(1, Math.abs(v) / Math.max(1, peak));
    return v >= 0
      ? `rgb(${Math.round(20 + 30 * t)},${Math.round(60 + 170 * t)},${Math.round(70 + 160 * t)})`
      : `rgb(${Math.round(70 + 180 * t)},${Math.round(30 + 40 * t)},${Math.round(60 + 90 * t)})`;
  };
  function canvasImage(w, h, label, draw) {
    const fig = el("figure", "emb-viz");
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    cv.setAttribute("role", "img");
    cv.setAttribute("aria-label", label);
    draw(cv.getContext("2d"), w, h);
    const cap = el("figcaption", "dim", label);
    const dl = el("button", "btn q", "PNG"); dl.type = "button";
    dl.addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = cv.toDataURL("image/png");
      a.download = `${label.replace(/[^a-z0-9]+/gi, "-")}.png`;
      a.click();
    });
    cap.append(" ", dl);
    fig.append(cv, cap);
    return fig;
  }
  // Heatmap strip from a signed series + peaks (duplicate entries).
  const stripImage = (series, peaks, label) => canvasImage(384, 28, label, (g, w, h) => {
    g.fillStyle = "#10141c"; g.fillRect(0, 0, w, h);
    const peak = Math.max(1, ...(peaks?.length ? peaks : series.map(Math.abs)));
    const bw = w / Math.max(1, series.length);
    series.forEach((v, i) => {
      g.fillStyle = color(v, peak);
      const bh = Math.max(2, (Math.abs(v) / peak) * (h - 4));
      g.fillRect(i * bw, v >= 0 ? h / 2 - bh / 2 : h / 2 - bh / 2, Math.max(1, bw - 0.5), bh);
    });
  });
  // Cube→sphere image: (x,y,z) dim triples from the cube [-1,1]³
  // mapped onto the unit sphere server-side; orthographic plot,
  // depth (z) drives size/alpha, teal front / rose back.
  function sphereImage(sphere, label) {
    if (!sphere?.points?.length) return el("div", "dim", "no sphere points");
    return canvasImage(288, 288, label, (g, w, h) => {
      g.fillStyle = "#10141c"; g.fillRect(0, 0, w, h);
      const cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 10;
      g.strokeStyle = "#334155"; g.lineWidth = 1;
      for (const f of [1, 0.66, 0.33]) {
        g.beginPath(); g.ellipse(cx, cy, r * f, r, 0, 0, Math.PI * 2); g.stroke();
        g.beginPath(); g.ellipse(cx, cy, r, r * f, 0, 0, Math.PI * 2); g.stroke();
      }
      g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2);
      g.strokeStyle = "#64748b"; g.stroke();
      const pts = [...sphere.points].sort((a, b) => a[2] - b[2]);
      for (const [x, y, z] of pts) {
        const rad = 1.5 + ((z + 1) / 2) * 2.5;
        g.globalAlpha = 0.35 + ((z + 1) / 2) * 0.65;
        g.fillStyle = z >= 0 ? "#2dd4bf" : "#fb7185";
        g.beginPath(); g.arc(cx + x * r, cy - y * r, rad, 0, Math.PI * 2); g.fill();
      }
      g.globalAlpha = 1;
      g.fillStyle = "#cbd5e1"; g.font = "10px monospace";
      g.fillText(`cube→sphere · ${sphere.points.length}/${sphere.triples} triples`, 6, h - 6);
    });
  }
  window.__embSphereImage = sphereImage;
  function vecImages(vec, label) {
    if (!vec) return [el("div", "dim", "no vector slices (missing/malformed vec)")];
    const peak = Math.max(1, vec.max, -vec.min);
    const heat = canvasImage(384, 96, `${label} heatmap ${vec.dims}d`, (g, w, h) => {
      g.fillStyle = "#10141c"; g.fillRect(0, 0, w, h);
      const cols = 32, rows = Math.ceil(vec.series.length / cols);
      const cw = w / cols, ch = h / rows;
      vec.series.forEach((v, i) => {
        g.fillStyle = color(v, peak);
        g.fillRect((i % cols) * cw, Math.floor(i / cols) * ch, cw - 1, ch - 1);
      });
    });
    const slices = canvasImage(384, 96, `${label} key slices energy`, (g, w, h) => {
      g.fillStyle = "#10141c"; g.fillRect(0, 0, w, h);
      const bw = w / vec.slices.length;
      const maxShare = Math.max(0.01, ...vec.slices.map((s) => s.energy_share));
      vec.slices.forEach((s, i) => {
        const bh = (s.energy_share / maxShare) * (h - 18);
        g.fillStyle = "#2dd4bf";
        g.fillRect(i * bw + 2, h - 14 - bh, bw - 4, bh);
        g.fillStyle = "#cbd5e1"; g.font = "9px monospace";
        g.fillText(`${s.from}`, i * bw + 2, h - 3);
        g.fillText(`${Math.round(s.energy_share * 100)}%`, i * bw + 2, h - 16 - bh);
      });
    });
    const hist = canvasImage(384, 96, `${label} histogram`, (g, w, h) => {
      g.fillStyle = "#10141c"; g.fillRect(0, 0, w, h);
      const bw = w / vec.histogram.length;
      const maxBin = Math.max(1, ...vec.histogram);
      vec.histogram.forEach((n, i) => {
        const bh = (n / maxBin) * (h - 18);
        g.fillStyle = i < 8 ? "#fb7185" : "#2dd4bf";
        g.fillRect(i * bw + 1, h - 14 - bh, bw - 2, bh);
      });
      g.fillStyle = "#cbd5e1"; g.font = "9px monospace";
      g.fillText("-127", 2, h - 3); g.fillText("0", w / 2 - 3, h - 3); g.fillText("127", w - 24, h - 3);
    });
    const wave = canvasImage(384, 96, `${label} signed series`, (g, w, h) => {
      g.fillStyle = "#10141c"; g.fillRect(0, 0, w, h);
      g.strokeStyle = "#475569"; g.beginPath();
      g.moveTo(0, h / 2); g.lineTo(w, h / 2); g.stroke();
      const bw = w / Math.max(1, vec.series.length);
      vec.series.forEach((v, i) => {
        g.fillStyle = color(v, peak);
        const bh = (Math.abs(v) / peak) * (h / 2 - 4);
        g.fillRect(i * bw, v >= 0 ? h / 2 - bh : h / 2, Math.max(1, bw - 0.5), Math.max(1, bh));
      });
      g.fillStyle = "#facc15";
      for (const t of vec.top_dims.slice(0, 8)) {
        const x = (t.dim / vec.dims) * w;
        g.fillRect(x, 2, 2, 6);
      }
    });
    // Complex spectral, information-theoretic & phase-space telemetry over vec.series
    const xs = Float64Array.from(vec.series);
    const M = xs.length;
    let l1 = 0, l2sq = 0, linf = 0, m3 = 0, m4 = 0;
    const mu = Number(vec.mean) || 0;
    const sd = Math.max(1e-9, Number(vec.std) || 1);
    for (let i = 0; i < M; i++) {
      const a = Math.abs(xs[i]);
      l1 += a; l2sq += xs[i] * xs[i]; if (a > linf) linf = a;
      const z = (xs[i] - mu) / sd;
      m3 += z * z * z; m4 += z * z * z * z;
    }
    const l2 = Math.sqrt(l2sq);
    const rms = l2 / Math.sqrt(Math.max(1, M));
    const crest = rms > 1e-12 ? linf / rms : 0;
    const skew = m3 / Math.max(1, M);
    const kurtosis = m4 / Math.max(1, M) - 3;
    // Gini sparsity index G(x) in [0, 1]
    const sortedAbs = Array.from(xs, Math.abs).sort((a, b) => a - b);
    let giniNum = 0;
    for (let i = 0; i < M; i++) giniNum += (2 * (i + 1) - M - 1) * sortedAbs[i];
    const gini = l1 > 1e-12 ? giniNum / (M * l1) : 0;
    // Shannon entropy H(X) and perplexity 2^H from quantized histogram
    const histTotal = vec.histogram.reduce((a, b) => a + b, 0) || 1;
    let hBits = 0;
    for (const c of vec.histogram) {
      if (c > 0) { const p = c / histTotal; hBits -= p * Math.log2(p); }
    }
    // Real-input DFT power spectral density (PSD), spectral centroid & Wiener spectral flatness
    const half = Math.floor(M / 2);
    const psd = new Float64Array(Math.max(1, half));
    let psdSum = 0, weightedFreq = 0, logPsdSum = 0;
    for (let k = 1; k <= half; k++) {
      let re = 0, im = 0;
      const w0 = (2 * Math.PI * k) / M;
      for (let n = 0; n < M; n++) { re += xs[n] * Math.cos(w0 * n); im -= xs[n] * Math.sin(w0 * n); }
      const pwr = (re * re + im * im) / M;
      psd[k - 1] = pwr;
      psdSum += pwr;
      weightedFreq += (k / half) * pwr;
      logPsdSum += Math.log(Math.max(1e-18, pwr));
    }
    const specCentroid = psdSum > 1e-18 ? weightedFreq / psdSum : 0;
    const specFlatness = half > 0 && psdSum > 1e-18 ? Math.exp(logPsdSum / half) / (psdSum / half) : 0;

    const spectralCanvas = canvasImage(384, 112, `${label} DFT PSD & phase portrait`, (g, w, h) => {
      g.fillStyle = "#10141c"; g.fillRect(0, 0, w, h);
      g.strokeStyle = "#1e293b"; g.strokeRect(0.5, 0.5, 255, h - 1); g.strokeRect(264.5, 0.5, 119, h - 1);
      const maxP = Math.max(1e-12, ...psd);
      const bw = 244 / Math.max(1, psd.length);
      for (let i = 0; i < psd.length; i++) {
        const bh = (psd[i] / maxP) * (h - 24);
        g.fillStyle = "#38bdf8";
        g.fillRect(6 + i * bw, h - 14 - bh, Math.max(1, bw - 0.5), bh);
      }
      g.fillStyle = "#94a3b8"; g.font = "9px monospace";
      g.fillText(`PSD |X(ω)|² · f_c=${specCentroid.toFixed(3)} · Ξ=${specFlatness.toFixed(3)}`, 6, 10);
      // Takens delay-coordinate phase portrait (x[t], x[t+1])
      const cx = 324, cy = h / 2 + 4, r = 42, invPeak = 1 / Math.max(1, peak);
      g.strokeStyle = "#334155"; g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();
      g.strokeStyle = "rgba(45,212,191,0.45)"; g.beginPath();
      for (let i = 0; i < M - 1; i++) {
        const px = cx + xs[i] * invPeak * r, py = cy - xs[i + 1] * invPeak * r;
        if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
      }
      g.stroke();
      g.fillStyle = "#94a3b8"; g.fillText("phase (x_t,x_{t+1})", 268, 10);
    });

    const mathBox = el("div", "emb-math");
    mathBox.append(el("div", "emb-math-eq",
      `‖x‖₁=${l1.toFixed(1)} · ‖x‖₂=${l2.toFixed(2)} · ‖x‖∞=${linf} · Gini=${gini.toFixed(4)} · H(X)=${hBits.toFixed(3)}b (2^H=${(2 ** hBits).toFixed(1)}) · Ξ=${specFlatness.toFixed(4)}`));
    const mGrid = el("div", "emb-math-grid");
    for (const [k, v, sub] of [
      ["Norms (ℓ₁ / ℓ₂ / ℓ∞)", `${l1.toFixed(0)} / ${l2.toFixed(2)} / ${linf}`, `crest factor ${crest.toFixed(3)}`],
      ["Gini Sparsity G(x)", gini.toFixed(4), `zeros ${vec.zeros} · sat ${vec.saturated}`],
      ["Shannon Entropy H(X)", `${hBits.toFixed(4)} bits`, `perplexity 2^H = ${(2 ** hBits).toFixed(2)}`],
      ["Higher Moments (γ₁, κ)", `skew ${skew.toFixed(3)} · kurt ${kurtosis.toFixed(3)}`, `μ=${vec.mean} · σ=${vec.std}`],
      ["Spectral Centroid f_c", specCentroid.toFixed(4), "normalized Nyquist [0,1]"],
      ["Wiener Flatness Ξ", specFlatness.toFixed(4), "1=white noise, 0=tonal"],
    ]) {
      const cell = el("div", "emb-math-cell");
      cell.append(el("span", "k", k), el("span", "v", v), el("span", "sub", sub));
      mGrid.append(cell);
    }
    mathBox.append(mGrid, spectralCanvas);
    const stats = el("div", "emb-item",
      `${vec.encoding} · ${vec.dims}d · stored ${vec.stored_bytes}B/${vec.stored_chars} chars · min ${vec.min} max ${vec.max} mean ${vec.mean} std ${vec.std} · norm(i8) ${vec.norm_i8} · zeros ${vec.zeros} · saturated ${vec.saturated}\ntop dims: ${vec.top_dims.map((t) => `${t.dim}:${t.value}`).join(" ")}`);
    return [stats, mathBox, sphereImage(vec.sphere, `${label} cube→sphere`), heat, slices, hist, wave];
  }
  function headerTable(fields, checks) {
    const box = el("div", "emb-item");
    const table = document.createElement("table");
    const head = document.createElement("tr");
    for (const t of ["field", "type", "size", "value"]) head.append(el("th", "", t));
    table.append(head);
    for (const f of fields ?? []) {
      const tr = document.createElement("tr");
      const val = typeof f.value === "string" ? f.value : JSON.stringify(f.value);
      for (const t of [f.name, f.type, String(f.size), val]) tr.append(el("td", "", t));
      table.append(tr);
    }
    box.append(table);
    for (const c of checks ?? []) {
      box.append(el("div", c.ok ? "emb-ok" : "emb-bad", `${c.ok ? "✓" : "✗"} ${c.field} — ${c.detail}`));
    }
    return box;
  }
  async function inspect(coll, id) {
    status(`inspecting ${coll}/${id}…`);
    const d = await req(
      `/v1/rag/admin/record?collection=${encodeURIComponent(coll)}&id=${encodeURIComponent(id)}`,
      { admin: true },
    );
    const parts = [el("div", d.header_ok ? "emb-ok" : "emb-bad",
      `${d.record_kind ?? "not found"} · ${d.storage_key} · header ${d.header_ok ? "appropriate ✓" : "problems ✗"}`)];
    parts.push(headerTable(d.fields, d.checks));
    if (d.shared) {
      parts.push(el("div", "emb-item", `shared row · ${d.shared.storage_key}`));
      parts.push(headerTable(d.shared.fields, d.shared.checks));
    }
    if (d.text_preview) parts.push(el("div", "emb-item", d.text_preview));
    parts.push(...vecImages(d.vec, `${coll}/${id}`));
    recOut.replaceChildren(...parts);
    status(`record ${coll}/${id} · ${d.header_ok ? "header ok" : "header problems"}`);
    recOut.scrollIntoView({ block: "nearest" });
  }
  const inspectBtnFor = (coll, id) => {
    const b = el("button", "btn q", "raw header + images"); b.type = "button";
    b.addEventListener("click", () => {
      collIn.value = coll; idIn.value = id;
      inspect(coll, id).catch(fail);
    });
    return b;
  };
  inspBtn.addEventListener("click", () => {
    const coll = collIn.value.trim(), id = idIn.value.trim();
    if (!coll || !id) { toast("enter collection and record id", true); return; }
    inspect(coll, id).catch(fail);
  });
  idIn.addEventListener("keydown", (e) => { if (e.key === "Enter") inspBtn.click(); });

  dupBtn.addEventListener("click", async () => {
    try {
      status("loading duplicates…");
      const coll = $id("emb-coll")?.value.trim();
      const qs = new URLSearchParams({ limit: "25" });
      if (coll) qs.set("collection", coll);
      const d = await req(`/v1/rag/admin/duplicates?${qs}`, { admin: true });
      const parts = [el("div", "emb-item",
        `scanned ${d.scanned} · exact-copy groups ${d.exact_groups} (${d.exact_rows} rows) · shared groups ${d.shared_groups} · references ${d.references} · broken shared ${d.broken_shared_groups}`)];
      for (const g of d.exact ?? []) {
        const box = el("div", "emb-item");
        box.append(el("div", "",
          `exact copies ×${g.copies} · ${g.collections.join(" + ")}${g.cross_index ? " · cross-index" : " · same index"} · keeper ${g.keeper.collection}/${g.keeper.id}\n${g.text_preview}`));
        for (const e of g.entries) {
          const line = el("div", e.header_ok ? "" : "emb-bad",
            `${e.collection} · id ${e.id} · ${e.doc ?? ""} ord ${e.ord ?? "?"} · ${e.embed_model ?? "?"} ${e.dims ?? "?"}d · ${e.at ?? ""}${e.header_problems.length ? ` · ✗ ${e.header_problems.join("; ")}` : " · header ✓"}`);
          line.append(" ", inspectBtnFor(e.collection, e.id));
          box.append(line);
          if (e.series?.length) box.append(stripImage(e.series, e.peaks, `${e.collection}/${e.id} slices`));
        }
        parts.push(box);
      }
      for (const g of d.shared ?? []) {
        const box = el("div", "emb-item");
        box.append(el("div", g.broken ? "emb-bad" : "",
          `shared ×${g.copies} refs · ${g.collections.join(" + ")} · shared_id ${g.shared_id}${g.broken ? " · BROKEN (shared row missing)" : ""} · recorded referenced_by ${g.referenced_by_recorded ?? "?"}\n${g.text_preview}`));
        if (g.shared_entry) {
          const line = el("div", g.shared_entry.header_ok ? "" : "emb-bad",
            `rag-shared · ${g.shared_entry.embed_model ?? "?"} ${g.shared_entry.dims ?? "?"}d${g.shared_entry.header_problems.length ? ` · ✗ ${g.shared_entry.header_problems.join("; ")}` : " · header ✓"}`);
          line.append(" ", inspectBtnFor("rag-shared", g.shared_id));
          box.append(line);
          if (g.shared_entry.series?.length) {
            box.append(stripImage(g.shared_entry.series, g.shared_entry.peaks, `rag-shared/${g.shared_id} slices`));
          }
        }
        for (const r of g.references) {
          const line = el("div", "",
            `ref ${r.collection} · id ${r.id} · ${r.doc ?? ""} ord ${r.ord ?? "?"} · ${r.at ?? ""}`);
          line.append(" ", inspectBtnFor(r.collection, r.id));
          box.append(line);
        }
        parts.push(box);
      }
      if (!d.exact_groups && !d.shared_groups) parts.push(el("div", "dim", "no duplicate entries"));
      dupOut.replaceChildren(...parts);
      status(`duplicates: ${d.exact_groups} exact groups, ${d.shared_groups} shared groups`);
    } catch (e) { fail(e); }
  });
})();
