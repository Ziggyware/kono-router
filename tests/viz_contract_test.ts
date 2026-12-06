/**
 * Research visualization contracts: numerical kernels (OkLCh + stats), exact
 * ASCK hedge-trigger mirror, flamegraph self-time / critical-path math, and
 * classic-script / DOM wiring for Learning, Lanes, Traces and Speciation.
 */
import { uiScriptOrder } from "./ui_src.ts";
import { hedgePlan } from "../math/stats.ts";
import { evaluateArmPolicies, ipsEstimate } from "../learning/lessons.ts";

const assert = (v: unknown, msg: string) => { if (!v) throw new Error(msg); };
const near = (a: number, b: number, tol: number, msg: string) => {
  assert(Number.isFinite(a) && Math.abs(a - b) <= tol, `${msg}: got ${a}, want ${b} (±${tol})`);
};

function evalViz(files: string[]): Record<string, any> {
  const g = globalThis as Record<string, any>;
  g.store ??= { get: (_k: string, d: unknown) => d, set: () => {} };
  const combined = files.map((f) => Deno.readTextFileSync(new URL("../" + f, import.meta.url))).join("\n;\n");
  new Function(combined)();
  return g;
}

Deno.test("vizMath: normal & log-normal kernels match closed forms and round-trip", () => {
  const { vizMath: M } = evalViz(["ui/viz.js"]);
  near(M.normalCdf(0), 0.5, 1e-7, "Φ(0)");
  near(M.normalQuantile(0.975), 1.959963984540054, 1e-7, "z_0.975");
  near(M.normalQuantile(0.95), 1.6448536269514722, 1e-7, "z_0.95");
  for (const p of [1e-6, 0.001, 0.05, 0.25, 0.5, 0.9, 0.999, 1 - 1e-7]) {
    const z = M.normalQuantile(p);
    near(M.normalCdf(z), p, 1e-6, `Φ(Q(${p}))`);
  }
  const mu = Math.log(420), sigma = 0.55;
  near(M.lnQuantile(mu, sigma, 0.5), 420, 1e-6, "log-normal median");
  for (const p of [0.05, 0.5, 0.95, 0.999]) {
    const t = M.lnQuantile(mu, sigma, p);
    near(M.lnCdf(t, mu, sigma), p, 1e-6, `lnCdf(lnQuantile(${p}))`);
    near(M.lnCdf(t, mu, sigma) + M.lnSf(t, mu, sigma), 1, 1e-9, "CDF + SF = 1");
  }
  // Density w.r.t. ln t integrates to ~1 on a dense log grid.
  let area = 0;
  const l0 = Math.log(1), l1 = Math.log(1e6), n = 4000;
  for (let i = 0; i < n; i++) {
    const a = Math.exp(l0 + (i / n) * (l1 - l0)), b = Math.exp(l0 + ((i + 1) / n) * (l1 - l0));
    area += M.lnPdfLog((a + b) / 2, mu, sigma) * Math.log(b / a);
  }
  near(area, 1, 2e-3, "log-x log-normal PDF integrates to 1");
});

Deno.test("vizMath: regularized incomplete beta, credible intervals & Wilson bounds", () => {
  const { vizMath: M } = evalViz(["ui/viz.js"]);
  for (const x of [1e-5, 0.01, 0.2, 0.5, 0.8, 0.99, 1 - 1e-5]) {
    near(M.betaCdf(x, 1, 1), x, 1e-8, "Beta(1,1) CDF");
    near(M.betaCdf(x, 2, 2), 3 * x * x - 2 * x * x * x, 1e-7, "Beta(2,2) CDF");
    near(M.betaCdf(x, 0.5, 0.5), (2 / Math.PI) * Math.asin(Math.sqrt(x)), 1e-7, "arcsine Beta(1/2,1/2) CDF");
    near(M.betaPdf(x, 2, 2), 6 * x * (1 - x), 1e-6, "Beta(2,2) PDF");
  }
  for (const [a, b] of [[1, 1], [2, 18], [45, 5], [0.4, 3.2], [120, 80]] as const) {
    for (const p of [0.005, 0.05, 0.5, 0.95, 0.995]) {
      const q = M.betaQuantile(p, a, b);
      assert(q >= 0 && q <= 1, `betaQuantile in [0,1] for (${a},${b})`);
      near(M.betaCdf(q, a, b), p, 2e-5, `betaCdf(betaQuantile(${p}), ${a}, ${b})`);
    }
    const [lo, hi] = M.betaCi(a, b, 0.9);
    assert(lo <= a / (a + b) && hi >= a / (a + b), "90% credible interval brackets posterior mean");
  }
  // Exact non-continuity-corrected Wilson 95% for k=40, n=100 ≈ [0.30940, 0.49796].
  const [wLo, wHi] = M.wilson(40, 100, 1.959963984540054);
  near(wLo, 0.30940, 2e-4, "Wilson lower");
  near(wHi, 0.49796, 2e-4, "Wilson upper");
  const [z0, z1] = M.wilson(0, 5);
  assert(z0 === 0 && z1 > 0 && z1 < 1, "Wilson handles zero successes");
});

Deno.test("vizMath: monotone cubic path has no overshoot on step/monotone data", () => {
  const { vizMath: M } = evalViz(["ui/viz.js"]);
  const pts: [number, number][] = [[0, 0], [10, 0], [20, 100], [30, 100], [40, 120], [50, 120]];
  const d = M.monotonePath(pts);
  const nums = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  // Fritsch–Carlson sets zero derivative at flat steps -> all control y within [0, 120].
  for (let i = 1; i < nums.length; i += 2) {
    assert(nums[i] >= -1e-6 && nums[i] <= 120 + 1e-6, `control y ${nums[i]} overshot [0,120]`);
  }
  assert(M.monotonePath([]) === "", "empty series produces empty path");
  assert(/^M1(?:\.0+)?,2(?:\.0+)?$/.test(M.monotonePath([[1, 2]])), "single point produces a move-to without segments");
});

Deno.test("lanes hedge mirror matches math/stats.ts hedgePlan across modes and alternatives", () => {
  const g = evalViz(["ui/viz.js", "ui/viz-frame.js", "ui/lanes-viz.js"]);
  const planFn = g.lvizHedgePlan ?? (globalThis as any).lvizHedgePlan;
  assert(typeof planFn === "function", "lvizHedgePlan is defined");
  const c = { logTtftMu: Math.log(650), logTtftSigma: 0.62 };
  for (const mode of ["fast", "smart", "code", "reasoning"]) {
    const pol = {
      fast: { tailProbability: 0.20, minMs: 120, maxMs: 8000, killFloorMs: 4000 },
      smart: { tailProbability: 0.10, minMs: 150, maxMs: 8000, killFloorMs: 25000 },
      code: { tailProbability: 0.10, minMs: 150, maxMs: 8000, killFloorMs: 25000 },
      reasoning: { tailProbability: 0.05, minMs: 200, maxMs: 8000, killFloorMs: 90000 },
    }[mode]!;
    for (const alt of [0, 1, 2, 3]) {
      const ui = planFn(mode, c, alt);
      const ref = hedgePlan({
        mu: c.logTtftMu, sigma: c.logTtftSigma, alternatives: alt,
        tailProbability: pol.tailProbability, minMs: pol.minMs, maxMs: pol.maxMs,
        killFloorMs: pol.killFloorMs, killCeilMs: 300_000,
      });
      near(ui.hedgeMs, ref.hedgeMs, 1.01, `${mode} alt=${alt} hedgeMs`);
      near(ui.killMs, ref.killMs, 1.01, `${mode} alt=${alt} killMs`);
      near(ui.tail, ref.tail, 1e-9, `${mode} alt=${alt} tail`);
    }
  }
});

Deno.test("flamegraph span tree subtracts overlapping children and extracts critical path", () => {
  const g = globalThis as Record<string, any>;
  for (const f of ["ui/viz.js", "ui/viz-dag.js"]) new Function(Deno.readTextFileSync(new URL("../" + f, import.meta.url)))();
  const spans = [
    { id: "root", parent: null, name: "chat", start: 0, end: 1000, status: "ok", events: [], attrs: {} },
    { id: "a", parent: "root", name: "attempt", start: 100, end: 400, status: "error", events: [], attrs: {} },
    { id: "b", parent: "root", name: "attempt", start: 300, end: 900, status: "ok", events: [], attrs: {} },
    { id: "b1", parent: "b", name: "guard", start: 500, end: 850, status: "ok", events: [], attrs: {} },
  ];
  const { nodes } = g.vdagSpanTree(spans, 1000);
  // Root children cover [100,900] (union of [100,400] & [300,900]) -> self = 100 + 100 = 200.
  near(nodes.get("root").self, 200, 1e-6, "root self time clips overlapping children");
  near(nodes.get("b").self, 250, 1e-6, "child self time subtracts nested guard");
  near(nodes.get("a").self, 300, 1e-6, "leaf self = inclusive");
  const crit = g.vdagCriticalPath(spans);
  assert(crit.has("root") && crit.has("b") && crit.has("b1") && !crit.has("a"), "critical path follows latest-finishing chain");
});

Deno.test("off-policy IPS/DR expose CLT standard errors and Kish ESS", () => {
  // Uniform logging propensity 0.5 across 2 arms -> weights in {0, 2} -> ESS = n/2 exactly.
  const uniform = Array.from({ length: 20 }, (_, i) => ({
    taskClass: "chat" as const, action: i % 2 ? "baseline" : "verify", propensity: 0.5, reward: i % 2 ? 0 : 1,
  }));
  const ips = ipsEstimate(uniform, (l) => (l.action === "verify" ? 1 : 0));
  near(ips.effectiveSampleSize, 10, 1e-6, "Kish ESS under uniform 0.5 logging = n/2");
  near(ips.estimate, 1, 1e-6, "IPS value of always-verify");
  // Influence terms alternate {2, 0} (mean 1, sample var 20/19) -> SE = sqrt((20/19)/20) = 1/sqrt(19).
  near(ips.se, 1 / Math.sqrt(19), 1e-4, "CLT SE of alternating {2,0} influence terms");
  assert(ipsEstimate(uniform.map((l) => ({ ...l, action: "verify", reward: 1 })), () => 1).se === 0, "constant influence terms have SE 0");
  const noisy = uniform.map((l, i) => ({ ...l, reward: l.action === "verify" ? (i % 4 === 1 ? 1 : 0.6) : 0.2 }));
  const pol = evaluateArmPolicies(noisy);
  assert(pol.length === 2, "evaluates both arms");
  for (const p of pol) {
    assert(p.ess > 0 && p.ess <= p.n, `ESS in (0, n] for ${p.arm}`);
    assert(p.ipsSe > 0 && p.drSe >= 0, `non-negative SEs for ${p.arm}`);
    assert(p.drSe <= p.ipsSe + 1e-6, `DR reduces or matches IPS variance for ${p.arm} (drSe=${p.drSe}, ipsSe=${p.ipsSe})`);
  }
  assert(ipsEstimate([uniform[0]], () => 1).se === 0, "n=1 has SE 0 (no CLT claim on a single point)");
});

Deno.test("viz slices are wired in dependency order, exist, and stay under 24 KiB", async () => {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const order = uiScriptOrder(html);
  const pos = (n: string) => order.indexOf("ui/" + n);
  for (const n of ["viz.js", "viz-frame.js", "viz-charts.js", "viz-charts-extra.js", "viz-dag.js", "lanes-viz.js", "traces-viz.js", "learning.js", "learning-view.js", "tools-speciation.js"]) {
    assert(pos(n) > 0, `${n} missing from index.html scripts`);
    const st = await Deno.stat(new URL("../ui/" + n, import.meta.url));
    assert(st.size < 24 * 1024, `${n} is ${st.size} B (>24 KiB warning budget)`);
  }
  assert(pos("viz.js") < pos("viz-frame.js") && pos("viz-frame.js") < pos("viz-charts.js"), "viz core precedes frame & charts");
  assert(pos("viz-charts.js") < pos("viz-charts-extra.js"), "viz-charts precedes viz-charts-extra");
  assert(pos("viz-dag.js") < pos("traces-viz.js") && pos("viz-dag.js") < pos("tools-speciation.js"), "viz-dag precedes DAG consumers");
  assert(pos("learning.js") < pos("learning-view.js") && pos("learning-view.js") < pos("boot.js"), "learning slices precede boot");
  assert(html.includes('<link rel="stylesheet" href="/ui/viz.css">'), "viz.css linked");
  const opSize = (await Deno.stat(new URL("../ui/ops.js", import.meta.url))).size;
  assert(opSize < 24 * 1024, `ui/ops.js exceeds 24 KiB (${opSize} B)`);
  assert(html.includes('data-v="learning"') && html.includes('id="v-learning"'), "Learning nav + section present");
  for (const id of ["lrn-classes", "lrn-kpis", "lrn-regret", "lrn-cal", "lrn-arms-pdf", "lrn-offpolicy", "lrn-shares", "lrn-models", "lrn-heatmap", "lrn-escalation", "lrn-recent", "lrn-lessons", "lanes-viz", "td-viz", "tpage-evolution", "oviz"]) {
    assert(html.includes(`id="${id}"`), `missing mount #${id}`);
  }
  for (const sym of ["i-download", "i-image"]) assert(html.includes(`<symbol id="${sym}"`), `missing icon #${sym}`);
});
