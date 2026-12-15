// BOOT
// =====================================================================
// Workspace hooks span several scripts; boot only after all have evaluated.
setTimeout(() => {
  if (wsp.open && wspSupported()) wspShow(true);
  else { wsp.open = false; globalThis.wspKit?.boot?.(); }
}, 0);
foldMount();
go(location.hash.slice(1) || "chat");
connState(null);
ping().catch(() => {});
setInterval(() => { if (!document.hidden) ping().catch(() => {}); }, (globalThis.konoTiming?.('timing_boot_1') ?? 60_000));
req("/v1/models").then((d) => { catalog = d.data ?? []; renderModelList(catalog); updateModelHint(); }).catch(() => { renderModelList([]); });
restoreConvFromServer();
// Keep volatile-storage warnings visible, but let routine status confirmations
// clear themselves quickly so they do not cover the app.
function storageBannerAutoDismiss(storage) {
  return (storage?.persistent === true || storage?.durability === "remote") && !storage?.warning;
}

