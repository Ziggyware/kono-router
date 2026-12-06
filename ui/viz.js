// =====================================================================
// VIZ · 1. Statistical kernels & perceptual (OkLCh) color science
// Dependency-free; safe to evaluate headlessly (tests) and in browsers.
// All top-level bindings are prefixed `viz` to avoid classic-script collisions.
// =====================================================================
"use strict";

const vizEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const vizClamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const vizFin = (x, d = 0) => Number.isFinite(x) ? x : d;

// ---- OkLab / OkLCh <-> linear sRGB (Björn Ottosson) with chroma gamut mapping ----
function vizOklabToLinear(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}
function vizLinearToSrgb(c) {
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055;
  return Math.round(vizClamp(v, 0, 1) * 255);
}
function vizHexToLinear(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const dec = (v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
  return [dec((n >> 16) & 255), dec((n >> 8) & 255), dec(n & 255)];
}
function vizLinearToOklab(r, g, b) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}
/** Gamut-mapped OkLCh -> rgb()/rgba() string (reduces chroma until in sRGB). */
function vizOklch(L, C, Hdeg, alpha = 1) {
  const h = (Hdeg * Math.PI) / 180;
  for (let c = Math.max(0, C); c >= 0; c -= 0.004) {
    const lin = vizOklabToLinear(vizClamp(L, 0, 1), c * Math.cos(h), c * Math.sin(h));
    if (lin.every((v) => v >= -0.0015 && v <= 1.0015)) {
      const [r, g, b] = lin.map(vizLinearToSrgb);
      return alpha >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${vizClamp(alpha, 0, 1).toFixed(3)})`;
    }
  }
  const [r, g, b] = vizOklabToLinear(vizClamp(L, 0, 1), 0, 0).map(vizLinearToSrgb);
  return `rgb(${r},${g},${b})`;
}
function vizMixOklab(hexA, hexB, t, alpha = 1) {
  const la = vizHexToLinear(hexA) ?? [0.2, 0.4, 0.8], lb = vizHexToLinear(hexB) ?? [0.8, 0.3, 0.2];
  const A = vizLinearToOklab(...la), B = vizLinearToOklab(...lb);
  const u = vizClamp(t, 0, 1);
  const [r, g, b] = vizOklabToLinear(A[0] + (B[0] - A[0]) * u, A[1] + (B[1] - A[1]) * u, A[2] + (B[2] - A[2]) * u).map(vizLinearToSrgb);
  return alpha >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${vizClamp(alpha, 0, 1).toFixed(3)})`;
}
/** Viridis-family perceptually uniform sequential ramp t∈[0,1] in OkLCh. */
function vizSeq(t, alpha = 1) {
  const u = vizClamp(t, 0, 1);
  const L = 0.26 + 0.66 * Math.pow(u, 0.85);
  const C = 0.05 + 0.115 * Math.sin(Math.PI * Math.min(1, u * 0.92));
  const H = 282 - 152 * u;
  return vizOklch(L, C, H, alpha);
}
/** Blue (-1) <-> neutral (0) <-> vermillion (+1) diverging scale in OkLab. */
function vizDiv(t, alpha = 1) {
  return t < 0 ? vizMixOklab("#0072B2", "#8c96a8", 1 + vizClamp(t, -1, 0), alpha) : vizMixOklab("#8c96a8", "#D55E00", vizClamp(t, 0, 1), alpha);
}
function vizIsLight() {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  if (root.dataset.theme) return root.dataset.theme === "light";
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches;
}
/** Okabe-Ito colorblind-safe categorical palette, luminance-tuned per theme. */
const VIZ_OKABE = [
  [0.76, 0.11, 230], // sky blue
  [0.78, 0.14, 70],  // amber / orange
  [0.72, 0.13, 155], // bluish green
  [0.66, 0.17, 25],  // vermillion
  [0.72, 0.13, 305], // reddish purple
  [0.84, 0.14, 95],  // yellow-lime
  [0.60, 0.14, 250], // deep blue
  [0.70, 0.10, 185], // teal
];
function vizColor(i, alpha = 1) {
  const k = Math.floor(Number.isFinite(i) ? i : 0);
  const [L, C, H] = VIZ_OKABE[((k % VIZ_OKABE.length) + VIZ_OKABE.length) % VIZ_OKABE.length];
  return vizOklch(vizIsLight() ? Math.max(0.46, L - 0.14) : L, C, H, alpha);
}
function vizToken(name, fallback) {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

// ---- Statistical kernels ----
const vizMath = (() => {
  /** Numerical Recipes erfc (|ε| < 1.2e-7). */
  function erfc(x) {
    const z = Math.abs(x), t = 2 / (2 + z);
    const ty = 4 * t - 2;
    const cof = [-1.3026537197817094, 6.4196979235649026e-1, 1.9476473204185836e-2, -9.561514786808631e-3, -9.46595344482036e-4,
      3.66839497852761e-4, 4.2523324806907e-5, -2.0278578112534e-5, -1.624290004647e-6, 1.303655835580e-6, 1.5626441722e-8,
      -8.5238095915e-8, 6.529054439e-9, 5.059343495e-9, -9.91364156e-10, -2.27365122e-10, 9.6467911e-11, 2.394038e-12,
      -6.886027e-12, 8.94487e-13, 3.13092e-13, -1.12708e-13, 3.81e-16, 7.106e-15];
    let d = 0, dd = 0;
    for (let j = cof.length - 1; j > 0; j--) { const tmp = d; d = ty * d - dd + cof[j]; dd = tmp; }
    const res = t * Math.exp(-z * z + 0.5 * (cof[0] + ty * d) - dd);
    return x >= 0 ? res : 2 - res;
  }
  const erf = (x) => 1 - erfc(x);
  const normalCdf = (x) => 0.5 * erfc(-x / Math.SQRT2);
  const normalSf = (x) => 0.5 * erfc(x / Math.SQRT2);

  /** Acklam inverse normal CDF + one Halley step (~1e-12 accuracy). */
  function normalQuantile(p) {
    if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
    const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
    const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
    const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
    const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
    const pl = 0.02425;
    let x;
    if (p < pl) {
      const q = Math.sqrt(-2 * Math.log(p));
      x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    } else if (p <= 1 - pl) {
      const q = p - 0.5, r = q * q;
      x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
    } else {
      const q = Math.sqrt(-2 * Math.log(1 - p));
      x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    }
    const e = normalCdf(x) - p, u = e * Math.sqrt(2 * Math.PI) * Math.exp(x * x / 2);
    return x - u / (1 + x * u / 2);
  }

  const lnQuantile = (mu, sigma, p) => Math.exp(mu + normalQuantile(p) * Math.max(1e-6, sigma));
  const lnCdf = (t, mu, sigma) => t <= 0 ? 0 : normalCdf((Math.log(t) - mu) / Math.max(1e-6, sigma));
  const lnSf = (t, mu, sigma) => t <= 0 ? 1 : normalSf((Math.log(t) - mu) / Math.max(1e-6, sigma));
  /** Density w.r.t. ln(t) — the area-preserving density when the x-axis is log time. */
  const lnPdfLog = (t, mu, sigma) => {
    if (t <= 0) return 0;
    const s = Math.max(1e-6, sigma), z = (Math.log(t) - mu) / s;
    return Math.exp(-0.5 * z * z) / (s * Math.sqrt(2 * Math.PI));
  };

  /** Lanczos log-gamma (g=7, n=9). */
  const LG_COF = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  function logGamma(z) {
    if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
    z -= 1;
    let x = LG_COF[0];
    for (let i = 1; i < 9; i++) x += LG_COF[i] / (z + i);
    const t = z + 7.5;
    return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
  }
  const logBeta = (a, b) => logGamma(a) + logGamma(b) - logGamma(a + b);
  function betaPdf(x, a, b) {
    if (!(a > 0 && b > 0) || x < 0 || x > 1) return 0;
    if (x === 0) return a < 1 ? Infinity : a === 1 ? b : 0;
    if (x === 1) return b < 1 ? Infinity : b === 1 ? a : 0;
    return Math.exp((a - 1) * Math.log(x) + (b - 1) * Math.log1p(-x) - logBeta(a, b));
  }
  function betacf(x, a, b) {
    const qab = a + b, qap = a + 1, qam = a - 1;
    let c = 1, d = 1 - qab * x / qap;
    if (Math.abs(d) < 1e-30) d = 1e-30;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= 200; m++) {
      const m2 = 2 * m;
      let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < 1e-30) d = 1e-30;
      c = 1 + aa / c; if (Math.abs(c) < 1e-30) c = 1e-30;
      d = 1 / d; h *= d * c;
      aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
      d = 1 + aa * d; if (Math.abs(d) < 1e-30) d = 1e-30;
      c = 1 + aa / c; if (Math.abs(c) < 1e-30) c = 1e-30;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 3e-14) break;
    }
    return h;
  }
  function betaCdf(x, a, b) {
    if (!(a > 0 && b > 0) || Number.isNaN(x)) return NaN;
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x));
    if (x < (a + 1) / (a + b + 2)) return bt * betacf(x, a, b) / a;
    return 1 - bt * betacf(1 - x, b, a) / b;
  }
  /** Exact equal-tailed quantile of Beta(a,b) via safeguarded Newton–bisection. */
  function betaQuantile(p, a, b) {
    if (!(a > 0 && b > 0) || !(p > 0 && p < 1)) return p <= 0 ? 0 : 1;
    let lo = 0, hi = 1;
    const mean = a / (a + b), sd = Math.sqrt(a * b / ((a + b) ** 2 * (a + b + 1)));
    let x = vizClamp(mean + normalQuantile(p) * sd, 1e-9, 1 - 1e-9);
    for (let i = 0; i < 64; i++) {
      const c = betaCdf(x, a, b);
      if (Math.abs(c - p) < 1e-10) return x;
      if (c < p) lo = x; else hi = x;
      const pdf = betaPdf(x, a, b);
      const nx = pdf > 1e-300 ? x - (c - p) / pdf : NaN;
      x = Number.isFinite(nx) && nx > lo && nx < hi ? nx : 0.5 * (lo + hi);
      if (hi - lo < 1e-12) break;
    }
    return x;
  }
  const betaCi = (a, b, level = 0.9) => {
    const tail = (1 - level) / 2;
    return [betaQuantile(tail, a, b), betaQuantile(1 - tail, a, b)];
  };
  /** Wilson score interval for k/n binomial proportion. */
  function wilson(k, n, z = 1.6448536269514722) {
    if (!(n > 0)) return [0, 1];
    const p = k / n, z2 = z * z, den = 1 + z2 / n;
    const ctr = (p + z2 / (2 * n)) / den;
    const half = (z / den) * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
    return [Math.max(0, ctr - half), Math.min(1, ctr + half)];
  }
  /** Fritsch–Carlson monotone cubic path — smooth without overshooting CDFs/regret. */
  function monotonePath(pts) {
    const n = pts.length;
    if (!n) return "";
    if (n === 1) return `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
    if (n === 2) return `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}L${pts[1][0].toFixed(2)},${pts[1][1].toFixed(2)}`;
    const dx = [], dy = [], m = [], t = new Array(n);
    for (let i = 0; i < n - 1; i++) { dx.push(pts[i + 1][0] - pts[i][0]); dy.push(pts[i + 1][1] - pts[i][1]); m.push(dx[i] > 0 ? dy[i] / dx[i] : 0); }
    t[0] = m[0]; t[n - 1] = m[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (m[i - 1] * m[i] <= 0) t[i] = 0;
      else { const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1]; t[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]); }
    }
    let d = `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3;
      d += `C${(pts[i][0] + h).toFixed(2)},${(pts[i][1] + h * t[i]).toFixed(2)} ${(pts[i + 1][0] - h).toFixed(2)},${(pts[i + 1][1] - h * t[i + 1]).toFixed(2)} ${pts[i + 1][0].toFixed(2)},${pts[i + 1][1].toFixed(2)}`;
    }
    return d;
  }
  /** Epanechnikov KDE for latency/reward samples. */
  function kde(values, grid, bw) {
    const vals = values.filter(Number.isFinite);
    if (!vals.length) return grid.map(() => 0);
    const sd = Math.sqrt(vals.reduce((a, x) => a + x * x, 0) / vals.length - (vals.reduce((a, x) => a + x, 0) / vals.length) ** 2) || 1;
    const h = bw || Math.max(1e-6, 1.06 * Math.min(sd, 1) * Math.pow(vals.length, -0.2));
    const inv = 1 / (vals.length * h);
    return grid.map((x) => {
      let s = 0;
      for (const v of vals) { const u = (x - v) / h; if (Math.abs(u) < 1) s += 0.75 * (1 - u * u); }
      return s * inv;
    });
  }
  return { erf, erfc, normalCdf, normalSf, normalQuantile, lnQuantile, lnCdf, lnSf, lnPdfLog, logGamma, logBeta, betaPdf, betaCdf, betaQuantile, betaCi, wilson, monotonePath, kde };
})();
if (typeof globalThis !== "undefined") globalThis.vizMath = vizMath;
