// Pen layer: seeded wobble filters for sprite icons and a hand-inked frame that
// draws itself around each section after it slides open. Every opening gets a new
// seed, so strokes never repeat. Pure presentation; reads no app state.
(() => {
  const R = (a) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const f = (p) => p[0].toFixed(1) + " " + p[1].toFixed(1);

  // One pen stroke around a w*h box: rounded rect sampled, jittered with low-frequency drift,
  // started at a random point, overshooting its own start like a real pen.
  function stroke(w, h, rnd, off) {
    const r = Math.max(2, Math.min(14, w / 4, h / 4)), P = [];
    const line = (x0, y0, x1, y1) => { const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / 26)); for (let i = 0; i < n; i++) P.push([x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n]); };
    const arc = (cx, cy, a0) => { for (let i = 0; i < 3; i++) P.push([cx + r * Math.cos(a0 + i * Math.PI / 6), cy + r * Math.sin(a0 + i * Math.PI / 6)]); };
    line(r, 0, w - r, 0); arc(w - r, r, -Math.PI / 2); line(w, r, w, h - r); arc(w - r, h - r, 0);
    line(w - r, h, r, h); arc(r, h - r, Math.PI / 2); line(0, h - r, 0, r); arc(r, r, Math.PI);
    const ph = rnd() * 6.28, k = Math.floor(rnd() * P.length);
    const J = P.map((p, i) => [p[0] + off + (rnd() - .5) * 2 + Math.sin(i * .4 + ph) * .9, p[1] + off + (rnd() - .5) * 2 + Math.cos(i * .33 + ph) * .9]);
    const Q = J.slice(k).concat(J.slice(0, k));
    Q.push([Q[0][0] + 3 + rnd() * 4, Q[0][1] + 1 + rnd() * 3], [Q[1][0] + 4, Q[1][1] + 2]);
    let d = "M" + f(Q[0]);
    for (let i = 1; i < Q.length - 1; i++) d += "Q" + f(Q[i]) + " " + f([(Q[i][0] + Q[i + 1][0]) / 2, (Q[i][1] + Q[i + 1][1]) / 2]);
    return d + "L" + f(Q[Q.length - 1]);
  }

  function frame(w, h, seed, col) {
    const rnd = R(seed), a = stroke(w, h, rnd, 0), b = stroke(w, h, rnd, .9);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><style>path{fill:none;stroke:${col};stroke-opacity:.6;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:1;stroke-dashoffset:1;animation:d .8s cubic-bezier(.4,0,.2,1) forwards}path+path{stroke-opacity:.28;animation-duration:1s;animation-delay:.1s}@keyframes d{to{stroke-dashoffset:0}}</style><path pathLength="1" stroke-width="${(1.2 + rnd() * .5).toFixed(2)}" d="${a}"/><path pathLength="1" stroke-width=".8" d="${b}"/></svg>`;
    return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
  }
  globalThis.konoPen = { frame };
  if (typeof document === "undefined") return;

  const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const ink = document.createElement("div");
  ink.setAttribute("aria-hidden", "true");
  ink.style.cssText = "position:absolute;width:0;height:0;overflow:hidden";
  ink.innerHTML = '<svg width="0" height="0" focusable="false">' + [[3, .9, 1.5], [8, .7, 1.9], [15, 1.1, 1.2]].map(([s, q, k], i) =>
    `<filter id="pen-${"abc"[i]}" x="-8%" y="-8%" width="116%" height="116%"><feTurbulence type="fractalNoise" baseFrequency="${(q * .08).toFixed(3)}" numOctaves="2" seed="${s}"/><feDisplacementMap in="SourceGraphic" scale="${k}" xChannelSelector="R" yChannelSelector="G"/></filter>`).join("") + "</svg>";
  document.body.append(ink);

  let n = 0;
  const draw = (el) => {
    const w = el.offsetWidth, h = el.offsetHeight;
    if (!el.open || reduce || w < 40 || h < 20) return;
    const col = getComputedStyle(document.documentElement).getPropertyValue("--acc").trim() || "#999";
    el.style.backgroundImage = frame(w, h, (Date.now() + ++n * 7919) >>> 0, col);
    el.style.backgroundRepeat = "no-repeat";
    el.style.backgroundSize = "100% 100%";
  };
  // Frame waits for the slide to finish (height transition end), with a timer for engines that skip the transition.
  document.addEventListener("toggle", (e) => {
    const el = e.target;
    if (!(el instanceof HTMLDetailsElement)) return;
    if (!el.open) { el.style.backgroundImage = ""; return; }
    let done = false;
    const go = () => { if (done) return; done = true; el.removeEventListener("transitionend", onEnd); draw(el); };
    const onEnd = (ev) => { if (ev.target === el && ev.propertyName === "height") go(); };
    el.addEventListener("transitionend", onEnd);
    setTimeout(go, 560);
  }, true);
  document.querySelectorAll("details[open]").forEach(draw);
})();
