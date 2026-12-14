// Trace view styles: full-height list, dense 44px rows, semantic
// colour only, lavish-on-brutalist to match chat. Split out of
// ui/traces.js for the 24 KB cohesive ceiling; loaded after the list
// slices. Injected once; tr- classes + #v-traces layout overrides.
// ---- traces styles (injected; tr- classes only, CSS variables only) ----
(function trInjectStyles() {
  if (document.getElementById("tr-style")) return;
  document.head.insertAdjacentHTML("beforeend", `<style id="tr-style">
/* Full available height: the list is the screen, not a 42% split pane
   left over from the removed bottom inspector. Heading + bar stay
   compact and fixed; the list flexes to every remaining pixel. */
#v-traces .trx { height: 100%; min-height: 0; padding: 10px 14px 12px; }
#v-traces .traces-heading { margin: 0 0 8px; align-items: center; }
#v-traces .traces-heading h1 { font-size: 20px; margin: 0; }
#v-traces .traces-heading p, #v-traces .view-eyebrow { display: none; }
#v-traces .view-heading-icon { width: 36px; height: 36px; border-radius: 10px; }
#v-traces .trx-bar { margin-bottom: 8px; }
#v-traces .trx-bar .btn, #v-traces .trx-bar input, #v-traces .trx-bar select { min-height: 44px; }
#v-traces .trx-top { flex: 1 1 auto; min-height: 0; }
#v-traces .trx-top > .tl { flex: 1 1 auto; min-height: 0; max-height: none; height: 100%; padding: 6px; }
#tcount { font: 400 11px var(--mono); white-space: nowrap; }
.tr-group { border: 1px solid var(--line); border-radius: var(--r); background: var(--bg-2); margin-bottom: 6px; overflow: hidden; }
.tr-group-btn { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; min-height: 44px; padding: 6px 10px; border: 0; background: var(--surface); color: var(--fg); font: 600 12px var(--mono); text-align: left; cursor: pointer; }
.tr-group-btn:hover { background: var(--bg); }
.tr-group-btn .tr-chev { transition: transform 0.12s ease; }
.tr-group-btn[data-state="open"] .tr-chev { transform: rotate(90deg); }
.tr-group-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: none; max-width: 38%; }
.tr-group-desc { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 400; color: var(--mid); }
.tr-group-meta { margin-left: auto; color: var(--dim); font-weight: 400; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: none; max-width: 45%; }
.tr-turns { padding: 4px; display: flex; flex-direction: column; gap: 4px; }
.tr-group[data-state="closed"] .tr-turns { display: none; }
.tr-turn { border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--bg); overflow: hidden; }
.tr-turn[data-state="closed"] .tr-rows { display: none; }
.tr-rows { padding: 0 4px 4px 14px; display: flex; flex-direction: column; gap: 2px; }
.tr-row { min-width: 0; }
.tr-row-btn { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; min-height: 44px; padding: 5px 8px; border: 1px solid transparent; border-radius: var(--r-sm); background: none; color: var(--fg); font: 400 12px/1.4 var(--mono); text-align: left; cursor: pointer; }
.tr-row-btn:hover { background: var(--surface); border-color: var(--line); }
.tr-row-btn:focus-visible, .tr-group-btn:focus-visible, .tr-tabs button:focus-visible, .tr-more:focus-visible { outline: 2px solid var(--acc); outline-offset: 1px; }
.tr-row-btn .tr-chev { color: var(--dim); transition: transform 0.12s ease; flex: none; }
.tr-row-btn[data-state="open"] .tr-chev { transform: rotate(90deg); color: var(--acc); }
.tr-badge { flex: none; color: var(--acc); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; max-width: 30%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tr-row-user .tr-badge { color: var(--blue); }
.tr-row-user .tr-desc { font-weight: 600; }
.tr-row-thinking .tr-badge { color: var(--vio); }
.tr-row-thinking .tr-desc { color: var(--mid); font-style: italic; }
.tr-row-error .tr-badge, .tr-row-error .tr-desc { color: var(--bad); }
.tr-row-event .tr-badge { color: var(--warn); }
.tr-row-trace .tr-badge { color: var(--mid); }
.tr-desc { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tr-row-meta { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dim); font-size: 11px; }
.tr-err { flex: none; color: var(--bad); }
.tr-dur { flex: none; color: var(--dim); font-size: 11px; font-variant-numeric: tabular-nums; }
#v-traces .tl-op-ok { color: var(--ok); }
#v-traces .tl-op-warn { color: var(--warn); }
#v-traces .tl-op-bad { color: var(--bad); }
#v-traces .tl-op-info { color: var(--blue); }
.tr-body { margin: 0 4px 6px 22px; border-left: 2px solid var(--line-2); padding: 0 0 0 10px; min-width: 0; }
.tr-detail { border-bottom: 1px solid var(--line); min-width: 0; }
.tr-detail-title { padding: 6px 12px 0; color: var(--dim); font: 600 10px var(--mono); letter-spacing: 0.08em; text-transform: uppercase; }
.tr-detail pre { margin: 0; padding: 6px 12px 10px; font: 400 12px/1.55 var(--mono); white-space: pre-wrap; word-break: break-word; overflow: auto; max-height: 40dvh; }
.tr-tabs { display: flex; align-items: stretch; gap: 0; border-bottom: 1px solid var(--line); font: 400 11px var(--mono); flex-wrap: wrap; }
.tr-tabs button { border: 0; border-right: 1px solid var(--line); background: none; color: var(--dim); padding: 6px 12px; min-height: 44px; cursor: pointer; font: inherit; letter-spacing: 0.08em; text-transform: uppercase; }
.tr-tabs button:hover { color: var(--fg); }
.tr-tabs button[aria-selected="true"] { color: var(--acc); box-shadow: inset 0 -2px var(--acc); }
.tr-meta { align-self: center; padding: 0 10px; color: var(--dim); font-size: 11px; margin-left: auto; }
.tr-out { min-width: 0; overflow: auto; }
.tr-out pre { margin: 0; border: 0; border-radius: 0; background: none; padding: 10px 12px; font: 400 12px/1.55 var(--mono); white-space: pre-wrap; word-break: break-word; }
.tr-empty { color: var(--dim); padding: 12px; }
.tr-more { display: block; width: 100%; min-height: 44px; padding: 8px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--surface); color: var(--fg); font: 400 12px var(--mono); cursor: pointer; }
@media (max-width: 640px) {
  #v-traces .trx { padding: 6px 6px 8px; }
  #v-traces .view-heading-icon { display: none; }
  #v-traces .trx-top > .tl { padding: 4px; border-radius: var(--r-sm); }
  .tr-rows { padding-left: 8px; }
  .tr-body { margin-left: 10px; }
  .tr-group-label { max-width: 46%; }
}
@media (max-width: 360px) { .tr-dur, .tr-row-meta { display: none; } .tr-group-meta { display: none; } .tr-row-btn { font-size: 11px; } }
</style>`);
})();
// ---- end traces styles ----
