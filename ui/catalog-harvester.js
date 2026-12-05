// HARVESTER — browser-side verification → services.json registry entries
// =====================================================================
const CHALLENGE = { formula: "((17 * 23) + (19^2) - 48) / 2", expected: 352 };
let harvested = [];
function entropy(s) { const fr = new Map(); for (const c of s) fr.set(c, (fr.get(c) ?? 0) + 1); let h = 0; for (const n of fr.values()) { const p = n / s.length; h -= p * Math.log2(p); } return h; }
function shapes(input) {
  const u = input.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(u)) { const base = u.replace(/\/chat\/completions$/, ""); return [{ base, url: u, models: base + "/models" }]; }
  return [{ base: u, url: u + "/chat/completions", models: u + "/models" }, ...(/\/v1$/.test(u) ? [] : [{ base: u + "/v1", url: u + "/v1/chat/completions", models: u + "/v1/models" }])];
}
async function harvestOne(input, key, el) {
  const stage = (name, ok, ms_, detail) => el.insertAdjacentHTML("beforeend", `<div class="st"><span class="mid">${name}</span><span class="${ok ? "ok" : "no"}">${ok ? "ok" : "fail"} ${ms_ ? ms(ms_) : ""}</span><span class="dim">${esc(detail)}</span></div>`);
  const auth = key ? { Authorization: "Bearer " + key } : {};
  const timed = async (fn) => { const t0 = performance.now(); try { return [await fn(), performance.now() - t0, null]; } catch (e) { return [null, performance.now() - t0, e]; } };
  const why = (e) => e?.name === "TypeError" ? "network or CORS blocked from the browser" : e?.name === "TimeoutError" ? "timeout" : e?.message ?? String(e);
  for (const s of shapes(input)) {
    const [list, mMs, mErr] = await timed(async () => {
      const r = await fetch(s.models, { headers: auth, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json(); const arr = Array.isArray(j.data) ? j.data : Array.isArray(j) ? j : Array.isArray(j.models) ? j.models : [];
      return arr.map((m) => String(m.id ?? m.name ?? m)).filter(Boolean);
    });
    stage("models", Boolean(list?.length), mMs, list ? `${list.length} models · ${s.models}` : `${why(mErr)} · ${s.models}`);
    const model = list?.[0] ?? "gpt-4o-mini";
    const [reply, cMs, cErr] = await timed(async () => {
      const r = await fetch(s.url, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ model, temperature: 0, max_tokens: 32, messages: [{ role: "user", content: `Compute ${CHALLENGE.formula}. Reply with only the integer.` }] }) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      return String(j.choices?.[0]?.message?.content ?? j.response ?? j.content ?? "");
    });
    if (reply === null) { stage("challenge", false, cMs, `${why(cErr)} · ${s.url}`); continue; }
    const got = Number((reply.match(/-?\d+(?:\.\d+)?/) ?? [])[0]);
    const degenerate = reply.length >= 32 && entropy(reply.slice(0, 128)) < 1.15;
    const pass = got === CHALLENGE.expected && !degenerate;
    stage("challenge", pass, cMs, degenerate ? "low-entropy collapse" : `${CHALLENGE.formula} = ${CHALLENGE.expected}; got "${reply.trim().slice(0, 60)}"`);
    if (!pass) continue;
    const host = new URL(s.url).host;
    return {
      name: `Harvested ${host}`, category: "Harvested", baseUrl: s.base, url: s.url, modelsUrl: list?.length ? s.models : null, defaultModel: model,
      authRequired: Boolean(key), authMode: key ? "Bearer" : "None (Omit Header)", authHeader: null,
      notes: `Browser-verified ${new Date().toISOString().slice(0, 10)}${key ? "; needs a bearer key configured server-side" : ""}.`,
      telemetry: { overallStatus: "math_verified", activeModel: model, rttMs: Math.round(cMs), discoveredModels: (list ?? []).slice(0, 50),
        stages: { math: { status: "ok", latencyMs: Math.round(cMs), formula: CHALLENGE.formula, expected: CHALLENGE.expected, actual: got, rawReply: reply.trim().slice(0, 200) } } },
    };
  }
  return null;
}
$("#hgo").onclick = async () => {
  const urls = $("#hurls").value.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!urls.length) return;
  harvested = []; $("#hout").replaceChildren(); $("#hgo").disabled = true; $("#hcopy").disabled = true;
  await Promise.all(urls.map(async (u) => {
    const el = document.createElement("div"); el.className = "hv";
    el.innerHTML = `<div class="h"><b class="grow">${esc(u)}</b><span class="dim">…</span></div>`;
    $("#hout").append(el);
    const entry = await harvestOne(u, $("#hkey").value.trim(), el);
    $(".h span", el).outerHTML = entry ? `<span class="ok">verified</span>` : `<span class="no">rejected</span>`;
    if (entry) harvested.push(entry);
  }));
  $("#hgo").disabled = false; $("#hcopy").disabled = !harvested.length;
  toast(`${harvested.length}/${urls.length} verified`);
};
$("#hcopy").onclick = () => navigator.clipboard.writeText(JSON.stringify(harvested, null, 2)).then(() => toast(`${harvested.length} services.json entries copied`));

