// Provider intelligence scoreboard (Tools tab): live per-endpoint+model
// score, samples, shape verdict, last failure class, arena.ai rank.
// Data: GET /v1/providers/scoreboard (admin). Arena source + fetched-at
// are cited in the header so the prior's provenance is always visible.
function renderProviderScoreboard(d) {
  const host = document.querySelector("#tp-providers-body");
  if (!host) return;
  const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const arena = d?.arena ?? {};
  const rows = Array.isArray(d?.rows) ? d.rows : [];
  const head = `<p class="dim" style="margin:0 0 4px">Hedge race top-${escHtml(d?.hedge_top_k ?? 3)} · ${escHtml(d?.total_tuples ?? rows.length)} tuples · arena prior: ${escHtml(arena.source ?? "unavailable")}` +
    `${arena.fetched_at ? ` · fetched ${escHtml(arena.fetched_at)}` : " · not fetched yet"}` +
    `${arena.publish_date ? ` · board ${escHtml(arena.publish_date)}` : ""}` +
    `${arena.error ? ` · last refresh error: ${escHtml(arena.error)} (serving ${arena.models ? "stale cache" : "live/static order"})` : ""}</p>`;
  if (!rows.length) {
    host.innerHTML = head + `<p class="dim">No provider samples yet — scores appear after real chat traffic.</p>`;
    return;
  }
  const body = rows.map((r) => `<tr>` +
    `<td>${escHtml(r.endpoint)}</td><td>${escHtml(r.model)}</td>` +
    `<td>${Number(r.score ?? 0).toFixed(3)}</td><td>${escHtml(r.samples ?? 0)}</td>` +
    `<td>${escHtml(r.ttft_ewma_ms ?? "—")}ms</td>` +
    `<td>${escHtml(r.shape_verdict ?? "—")} (${escHtml(r.shape_ok ?? 0)}✓/${escHtml(r.shape_bad ?? 0)}✗)</td>` +
    `<td>${escHtml(r.last_failure_class ?? "—")}</td>` +
    `<td>${r.arena_rank ? `#${escHtml(r.arena_rank)} (${escHtml(Math.round(r.arena_rating ?? 0))})` : "—"}</td></tr>`).join("");
  host.innerHTML = head +
    `<div style="overflow:auto"><table class="tp-scoreboard"><thead><tr>` +
    `<th>Endpoint</th><th>Model</th><th>Score</th><th>Samples</th><th>TTFT EWMA</th><th>Shape verdict</th><th>Last failure</th><th>Arena rank</th>` +
    `</tr></thead><tbody>${body}</tbody></table></div>`;
}
async function loadProviderScoreboard() {
  const host = document.querySelector("#tp-providers-body");
  if (!host) return;
  host.innerHTML = `<p class="dim">Loading provider scoreboard…</p>`;
  try {
    renderProviderScoreboard(await req("/v1/providers/scoreboard?limit=100", { admin: true }));
  } catch (e) {
    host.innerHTML = `<p class="dim">Scoreboard unavailable: ${String(e?.message ?? e).replace(/</g, "&lt;")} (admin secret required)</p>`;
  }
}
document.querySelector("#tp-providers")?.addEventListener("toggle", (e) => {
  if (e.target.open) loadProviderScoreboard();
});
document.querySelector("#tp-providers-reload")?.addEventListener("click", loadProviderScoreboard);
