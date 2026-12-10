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
req("/v1/models").then((d) => { catalog = d.data ?? []; renderModelList(catalog); updateModelHint(); }).catch(() => {});
restoreConvFromServer();
// Keep volatile-storage warnings visible, but let routine status confirmations
// clear themselves quickly so they do not cover the app.
function storageBannerAutoDismiss(storage) {
  return (storage?.persistent === true || storage?.durability === "remote") && !storage?.warning;
}
req("/v1/storage/status").then((d) => {
  const storage = d?.storage && typeof d.storage === "object" ? d.storage : null;
  const volatile = storage?.persistent === false;
  const remote = storage?.durability === "remote";
  const known = remote || volatile || storage?.persistent === true;
  const banner = document.createElement("aside");
  banner.id = "storage-status-banner";
  banner.className = remote ? "remote" : volatile ? "volatile" : known ? "runtime" : "unknown";
  banner.setAttribute("role", "status");
  const message = remote
    ? "Remote Turso storage is active; saved workspace files and chats survive router-host replacement."
    : volatile
    ? "The router is using process-memory storage. Workspace files and saved chats can be lost when the service restarts or updates."
    : storage?.persistent === true
    ? "Deno KV is active. It survives process restarts when the host's KV volume is retained; host-replacement durability depends on deployment storage. Configure Turso for host-independent persistence."
    : "Storage durability could not be confirmed. Avoid relying on saved data until the router reports its storage status.";
  const copy = document.createElement("div");
  const heading = document.createElement("strong");
  heading.textContent = "Saving status:";
  copy.append(heading, document.createTextNode(` ${storage?.warning ? `${storage.warning} ` : ""}${message}`));
  if (volatile) {
    const advice = document.createElement("span");
    advice.textContent = "Export important workspace files now and configure durable Deno KV or Turso storage.";
    copy.append(advice);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "storage-status-close";
  close.setAttribute("aria-label", "Dismiss saving status");
  close.textContent = "×";
  close.addEventListener("click", () => banner.remove(), { once: true });
  banner.append(copy, close);
  document.body.prepend(banner);
  if (storageBannerAutoDismiss(storage)) setTimeout(() => banner.remove(), (globalThis.konoTiming?.('timing_boot_2') ?? 8000));
}).catch((e) => {
  console.warn("Could not confirm persistence status:", e.message);
});
