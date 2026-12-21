// Live turn strip: the system's current state and the data it is
// receiving, in real time and in plain form, directly under the message
// meta while a turn streams.
//
// The strip answers three questions at a glance (user Dec 21):
//   1. what is happening now   — state (run state or phase) + elapsed;
//   2. what is it working on   — model + the live tool/round line;
//   3. what data is arriving   — a char counter and the growing tail of
//      the streamed text (content + reasoning in stream order), with the
//      same pastel->solid fade as provider rows (.sr-fresh).
// Backend stream-attempt churn is NOT part of the strip — that telemetry
// lives in the folded routing details (ui/chat-stream-rows.js).
// Keyed spans updated in place per paint; removed when the turn ends.
const ChatLiveStrip = (() => {
  function ensure(el) {
    let strip = el.querySelector(":scope > .live-strip");
    if (strip) return strip;
    strip = document.createElement("div");
    strip.className = "live-strip";
    strip.innerHTML =
      `<div class="ls-row">` +
      `<span class="ls-state"></span>` +
      `<span class="ls-sep"> · </span><span class="ls-model"></span>` +
      `<span class="ls-sep"> · </span><span class="ls-count"></span>` +
      `<span class="ls-sep"> · </span><span class="ls-time"></span>` +
      `</div>` +
      `<div class="ls-tools" hidden></div>` +
      `<div class="ls-tail" hidden></div>`;
    const meta = el.querySelector(":scope > .meta");
    if (meta) meta.after(strip); else el.prepend(strip);
    return strip;
  }

  // Text with the pastel->solid fade restarted on change (reuses the
  // .sr-fresh animation; unchanged values never re-flash).
  function setVal(span, text, fresh = true) {
    if (span.textContent === text) return;
    span.textContent = text;
    if (!fresh) return;
    span.classList.remove("sr-fresh");
    void span.offsetWidth;
    span.classList.add("sr-fresh");
  }

  function stateOf(k, now) {
    const activity = k.activity ?? {};
    if (activity.runState && typeof ChatDeadlineView !== "undefined" && typeof ChatDeadlineView.state === "function") {
      const s = ChatDeadlineView.state(activity.runState, activity.deadlines, now);
      if (s) return s;
    }
    return activity.phase || "working";
  }

  function modelOf(k) {
    const winner = (k.streamRows ?? []).find((r) => r.state === "winner");
    return k.liveModel || winner?.model || k.provider || "";
  }

  function paint(el, m, k) {
    if (!el) return;
    const live = Boolean(k?.live);
    const existing = el.querySelector(":scope > .live-strip");
    if (!live) { if (existing) existing.remove(); return; }
    const strip = ensure(el);
    const now = performance.now();
    const activity = k.activity ?? {};
    setVal(strip.querySelector(".ls-state"), stateOf(k, now), false);
    const model = modelOf(k);
    const modelEl = strip.querySelector(".ls-model");
    setVal(modelEl, model, false);
    modelEl.hidden = !model;
    strip.querySelectorAll(".ls-sep")[0].hidden = !model;
    const chars = k.liveChars ?? 0;
    setVal(strip.querySelector(".ls-count"), `${chars.toLocaleString("en-US")} chars`, chars > 0);
    const started = activity.started ?? now;
    strip.querySelector(".ls-time").textContent = `${Math.max(0, Math.floor((now - started) / 1000))}s`;
    const tools = strip.querySelector(".ls-tools");
    const toolText = String(k.toolRun ?? "").trim();
    tools.hidden = !toolText;
    setVal(tools, toolText ? `⚙ ${toolText}` : "", false);
    const tail = strip.querySelector(".ls-tail");
    const tailText = String(k.liveTail ?? "").trim();
    tail.hidden = !tailText;
    setVal(tail, tailText ? `“…${tailText}”` : "", true);
  }

  return { paint, stateOf, modelOf };
})();
