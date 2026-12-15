// Rich health for kono-embeddings: JSON snapshot at /health and an
// HTML dashboard at / (the https/443 root on Render). Metrics are
// in-process counters since boot — no persistence, no secrets (the
// shared key is reported only as auth_required: true/false).
import { neuralEmbedCacheDir, neuralEmbedEnabled, neuralEmbedInferTimeoutMs, neuralEmbedLoaded, neuralEmbedModelId, neuralEmbedUnloadCount } from "../toolbox/neural-embed.ts";
import { DIM } from "../toolbox/vec.ts";
import { governorStatus } from "../engine/memory-governor.ts";

const bootAt = Date.now();
const LAT_CAP = 512;
const latencies: number[] = [];
const minuteBuckets = new Map<number, { requests: number; inputs: number; errors: number }>();

export const embedMetrics = {
  requests: 0,
  health_checks: 0,
  in_flight: 0,
  in_flight_peak: 0,
  by_route: {} as Record<string, number>,
  by_status: {} as Record<string, number>,
  errors_by_code: {} as Record<string, number>,
  embed_requests: 0,
  embed_inputs: 0,
  embed_chars: 0,
  neural_batches: 0,
  neural_inputs: 0,
  hash_batches: 0,
  hash_inputs: 0,
  last_request_at: null as string | null,
  last_embed_at: null as string | null,
  last_error: null as { at: string; code: string; status: number } | null,
};

function bucket(now = Date.now()) {
  const m = Math.floor(now / 60_000);
  let b = minuteBuckets.get(m);
  if (!b) { b = { requests: 0, inputs: 0, errors: 0 }; minuteBuckets.set(m, b); }
  for (const k of minuteBuckets.keys()) if (k < m - 59) minuteBuckets.delete(k);
  return b;
}

export function recordRequest(route: string, status: number, ms: number, errorCode?: string): void {
  if (route === "/health" || route === "/healthz" || route === "/") { embedMetrics.health_checks++; return; }
  embedMetrics.requests++;
  embedMetrics.by_route[route] = (embedMetrics.by_route[route] ?? 0) + 1;
  const cls = `${Math.floor(status / 100)}xx`;
  embedMetrics.by_status[cls] = (embedMetrics.by_status[cls] ?? 0) + 1;
  embedMetrics.last_request_at = new Date().toISOString();
  latencies.push(ms);
  if (latencies.length > LAT_CAP) latencies.shift();
  const b = bucket();
  b.requests++;
  if (status >= 400) {
    b.errors++;
    const code = errorCode ?? `http_${status}`;
    embedMetrics.errors_by_code[code] = (embedMetrics.errors_by_code[code] ?? 0) + 1;
    embedMetrics.last_error = { at: new Date().toISOString(), code, status };
  }
}

export function recordEmbed(inputs: number, chars: number, neural: boolean): void {
  embedMetrics.embed_requests++;
  embedMetrics.embed_inputs += inputs;
  embedMetrics.embed_chars += chars;
  embedMetrics.last_embed_at = new Date().toISOString();
  if (neural) { embedMetrics.neural_batches++; embedMetrics.neural_inputs += inputs; }
  else { embedMetrics.hash_batches++; embedMetrics.hash_inputs += inputs; }
  bucket().inputs += inputs;
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] * 10) / 10;
}

export function embedHealthSnapshot(authRequired: boolean, allowHash: boolean, limits: { max_inputs: number; max_chars: number }) {
  const mem = Deno.memoryUsage();
  const gov = governorStatus();
  const neural = neuralEmbedEnabled();
  const loaded = neuralEmbedLoaded();
  const served = neural ? neuralEmbedModelId() : "hash-384";
  const degraded = (neural && !loaded && embedMetrics.hash_batches > 0) || gov.level !== "ok";
  const sorted = [...latencies].sort((a, b) => a - b);
  const nowMin = Math.floor(Date.now() / 60_000);
  const perMinute = Array.from({ length: 60 }, (_, i) => {
    const m = nowMin - 59 + i;
    const b = minuteBuckets.get(m);
    return { minute: new Date(m * 60_000).toISOString(), requests: b?.requests ?? 0, inputs: b?.inputs ?? 0, errors: b?.errors ?? 0 };
  });
  const uptimeS = Math.round((Date.now() - bootAt) / 1000);
  return {
    ok: true,
    status: degraded ? "degraded" : "ok",
    service: "kono-embeddings",
    version: "1",
    now: new Date().toISOString(),
    started_at: new Date(bootAt).toISOString(),
    uptime_s: uptimeS,
    model: served,
    dims: DIM,
    neural_enabled: neural,
    neural_loaded: loaded,
    auth_required: authRequired,
    memory_mb: Math.round(mem.rss / 1048576),
    memory: {
      rss_mb: Math.round(mem.rss / 1048576),
      heap_used_mb: Math.round(mem.heapUsed / 1048576),
      heap_total_mb: Math.round(mem.heapTotal / 1048576),
      external_mb: Math.round(mem.external / 1048576),
      governor_level: gov.level,
      thresholds_mb: {
        warn: Number(Deno.env.get("KONO_MEM_WARN_MB")) || 260,
        shed: Number(Deno.env.get("KONO_MEM_SHED_MB")) || 320,
        critical: Number(Deno.env.get("KONO_MEM_CRITICAL_MB")) || 380,
      },
    },
    engine: {
      configured_model: neuralEmbedModelId(),
      served_model: served,
      dims: DIM,
      neural_enabled: neural,
      neural_loaded: loaded,
      unload_count: neuralEmbedUnloadCount(),
      idle_unload_ms: Number(Deno.env.get("KONO_EMBED_IDLE_UNLOAD_MS") ?? 15000),
      infer_timeout_ms: neuralEmbedInferTimeoutMs(),
      allow_hash_fallback: allowHash,
      cache_dir: neuralEmbedCacheDir().split("/").slice(-2).join("/"),
      prewarm: Deno.env.get("KONO_EMBED_PREWARM") === "1",
    },
    traffic: {
      requests: embedMetrics.requests,
      health_checks: embedMetrics.health_checks,
      in_flight: embedMetrics.in_flight,
      in_flight_peak: embedMetrics.in_flight_peak,
      requests_per_min_avg: uptimeS > 0 ? Math.round(embedMetrics.requests / (uptimeS / 60) * 10) / 10 : 0,
      by_route: embedMetrics.by_route,
      by_status: embedMetrics.by_status,
      errors_by_code: embedMetrics.errors_by_code,
      last_request_at: embedMetrics.last_request_at,
      last_error: embedMetrics.last_error,
      per_minute: perMinute,
    },
    embeddings: {
      requests: embedMetrics.embed_requests,
      inputs: embedMetrics.embed_inputs,
      chars: embedMetrics.embed_chars,
      est_tokens: Math.ceil(embedMetrics.embed_chars / 4),
      avg_inputs_per_request: embedMetrics.embed_requests ? Math.round(embedMetrics.embed_inputs / embedMetrics.embed_requests * 10) / 10 : 0,
      neural_batches: embedMetrics.neural_batches,
      neural_inputs: embedMetrics.neural_inputs,
      hash_batches: embedMetrics.hash_batches,
      hash_inputs: embedMetrics.hash_inputs,
      neural_share_pct: embedMetrics.embed_inputs ? Math.round(embedMetrics.neural_inputs / embedMetrics.embed_inputs * 1000) / 10 : null,
      last_embed_at: embedMetrics.last_embed_at,
    },
    latency_ms: {
      samples: sorted.length,
      avg: sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length * 10) / 10 : 0,
      p50: pct(sorted, 0.5),
      p95: pct(sorted, 0.95),
      p99: pct(sorted, 0.99),
      max: sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : 0,
      last: latencies.length ? Math.round(latencies[latencies.length - 1] * 10) / 10 : 0,
    },
    limits,
    endpoints: { health: "/health", dashboard: "/", embeddings: "/v1/embeddings", models: "/v1/models", discovery: "/.well-known/kono-embeddings" },
  };
}

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export function embedHealthHtml(snap: ReturnType<typeof embedHealthSnapshot>): string {
  const rows = (obj: Record<string, unknown>) =>
    Object.entries(obj).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(typeof v === "object" ? JSON.stringify(v) : v)}</td></tr>`).join("");
  const badge = snap.status === "ok" ? "#2ea043" : "#d29922";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>kono-embeddings health</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0a1628;color:#dbe7f5;font:13px/1.45 system-ui,sans-serif;padding:4px}
h1{font-size:16px;margin:0;padding:4px}h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#8fb3d9;margin:0;padding:4px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:4px}
section{background:#0f2138;padding:4px}table{width:100%;border-collapse:collapse}
td{padding:2px 4px;border-bottom:1px solid #1c3a5c;vertical-align:top;word-break:break-word}
td:first-child{color:#8fb3d9;width:45%}.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:${badge}}
a{color:#58a6ff}canvas{width:100%;height:60px;display:block}
</style></head><body>
<h1><span class="dot" id="dot"></span> kono-embeddings <span id="status">${esc(snap.status)}</span>
 · ${esc(snap.model)} · ${snap.dims}d · up <span id="uptime">${snap.uptime_s}</span>s
 · <a href="/health">/health JSON</a></h1>
<div class="grid">
<section><h2>Engine</h2><table id="engine">${rows(snap.engine)}</table></section>
<section><h2>Memory</h2><table id="memory">${rows(snap.memory as unknown as Record<string, unknown>)}</table></section>
<section><h2>Embeddings</h2><table id="embeddings">${rows(snap.embeddings as unknown as Record<string, unknown>)}</table></section>
<section><h2>Latency ms</h2><table id="latency">${rows(snap.latency_ms as unknown as Record<string, unknown>)}</table></section>
<section><h2>Traffic</h2><table id="traffic">${rows({ requests: snap.traffic.requests, health_checks: snap.traffic.health_checks, in_flight: snap.traffic.in_flight, in_flight_peak: snap.traffic.in_flight_peak, requests_per_min_avg: snap.traffic.requests_per_min_avg, by_route: snap.traffic.by_route, by_status: snap.traffic.by_status, errors_by_code: snap.traffic.errors_by_code, last_request_at: snap.traffic.last_request_at, last_error: snap.traffic.last_error })}</table></section>
<section><h2>Requests / minute (60m)</h2><canvas id="spark" width="600" height="60"></canvas>
<table><tr><td>limits</td><td>${esc(JSON.stringify(snap.limits))}</td></tr>
<tr><td>auth_required</td><td>${snap.auth_required}</td></tr>
<tr><td>started_at</td><td>${esc(snap.started_at)}</td></tr>
<tr><td>updated</td><td id="now">${esc(snap.now)}</td></tr></table></section>
</div>
<script>
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fill=(id,obj)=>{document.getElementById(id).innerHTML=Object.entries(obj).map(([k,v])=>'<tr><td>'+esc(k)+'</td><td>'+esc(typeof v==='object'?JSON.stringify(v):v)+'</td></tr>').join('')};
async function tick(){try{const h=await(await fetch('/health')).json();
document.getElementById('status').textContent=h.status;
document.getElementById('dot').style.background=h.status==='ok'?'#2ea043':'#d29922';
document.getElementById('uptime').textContent=h.uptime_s;
document.getElementById('now').textContent=h.now;
fill('engine',h.engine);fill('memory',h.memory);fill('embeddings',h.embeddings);fill('latency',h.latency_ms);
const t={...h.traffic};delete t.per_minute;fill('traffic',t);
const c=document.getElementById('spark'),x=c.getContext('2d');x.clearRect(0,0,600,60);
const max=Math.max(1,...h.traffic.per_minute.map(b=>b.requests));
h.traffic.per_minute.forEach((b,i)=>{const bh=b.requests/max*56;x.fillStyle=b.errors?'#f85149':'#58a6ff';x.fillRect(i*10,60-bh,8,bh)});
}catch(e){document.getElementById('status').textContent='unreachable'}}
tick();setInterval(tick,5000);
</script></body></html>`;
}
