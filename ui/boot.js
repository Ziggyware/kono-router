// BOOT
// =====================================================================
foldMount();
armArchitect();
go(location.hash.slice(1) || "chat");
connState(null);
ping().catch(() => {});
setInterval(() => { if (!document.hidden && current !== "lanes") ping().catch(() => {}); }, 60_000);
req("/v1/models").then((d) => { catalog = d.data ?? []; renderModelList(catalog); updateModelHint(); }).catch(() => {});
restoreConvFromServer();
// Never imply that workspace/chat writes are durable when the server fell back
// to an isolate-local map. Keep this visible (not a transient toast) so users
// can export work or configure a durable KV before a restart/update.
req("/v1/storage/status").then((d) => {
  const storage = d.storage ?? {};
  const banner = document.createElement("aside");
  banner.id = "storage-status-banner";
  banner.className = storage.durability === "remote" ? "remote" : storage.persistent === false ? "volatile" : "runtime";
  banner.setAttribute("role", "status");
  const message = storage.durability === "remote"
    ? "Remote Turso storage is active; saved workspace files and chats survive router-host replacement."
    : storage.persistent === false
    ? "The router is using process-memory storage. Workspace files and saved chats can be lost when the service restarts or updates."
    : "Deno KV is active. It survives process restarts when the host's KV volume is retained; host-replacement durability depends on deployment storage. Configure Turso for host-independent persistence.";
  banner.innerHTML = `<strong>Saving status:</strong> ${esc(storage.warning ? `${storage.warning} ${message}` : message)}${storage.persistent === false ? " <span>Export important workspace files now and configure durable Deno KV or Turso storage.</span>" : ""}`;
  document.body.prepend(banner);
}).catch((e) => {
  console.warn("Could not confirm persistence status:", e.message);
});
