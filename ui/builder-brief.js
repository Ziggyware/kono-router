// Project brief: local draft per chat; workspace persistence is explicit.
const BUILDER_BRIEF_PATH = ".appbuilder/brief.json";
const BUILDER_BRIEF_LIMIT = 12000;
const BUILDER_BRIEF_FIELDS = ["intent", "acceptance", "scenarios"];
let builderBriefSession = null;
const builderBriefEmpty = () => ({ version: 1, intent: "", acceptance: "", scenarios: "" });
function builderBriefValidate(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1) throw new Error("Unsupported brief format");
  const result = builderBriefEmpty();
  for (const field of BUILDER_BRIEF_FIELDS) {
    if (typeof value[field] !== "string" || value[field].length > BUILDER_BRIEF_LIMIT) throw new Error("Invalid or oversized " + field);
    result[field] = value[field];
  }
  return result;
}
function builderBriefCurrent() {
  const brief = builderBriefEmpty();
  for (const field of BUILDER_BRIEF_FIELDS) brief[field] = $("#builder-" + field).value;
  return builderBriefValidate(brief);
}
function builderBriefSet(brief) {
  for (const field of BUILDER_BRIEF_FIELDS) $("#builder-" + field).value = brief[field];
}
function builderBriefKey(id) { return "builder.brief." + id; }
function builderBriefStatus(message, error = false) {
  const el = $("#builder-brief-status");
  el.textContent = message;
  el.classList.toggle("err", error);
}
function builderBriefSaveDraft() {
  if (!builderBriefSession || builderBriefSession !== sessionId()) { builderBriefStatus("Chat changed; reopen the builder before editing this brief.", true); return false; }
  const ok = store.set(builderBriefKey(builderBriefSession), builderBriefCurrent());
  builderBriefStatus(ok ? "Draft saved in this browser for the current chat. Save to workspace to share with the project." : "Draft could not be saved in this browser. Save to workspace or copy it before leaving.", !ok);
  return ok;
}
function builderBriefOpen() {
  const id = sessionId();
  if (builderBriefSession === id) return;
  builderBriefSession = id;
  try { builderBriefSet(builderBriefValidate(store.get(builderBriefKey(id), builderBriefEmpty()))); }
  catch { builderBriefSet(builderBriefEmpty()); builderBriefStatus("The local brief could not be read; load a workspace copy if available.", true); return; }
  builderBriefStatus("Drafts are stored in this browser for the current chat. Save to workspace to share with the project.");
}
function builderBriefPrompt(brief, planningOnly) {
  const b = builderBriefValidate(brief);
  if (!BUILDER_BRIEF_FIELDS.some((f) => b[f].trim())) return "";
  const task = planningOnly
    ? "In the architecture and ordered plan, address every supplied criterion and journey. Do not claim tests were implemented or run."
    : "Treat the acceptance criteria and journeys as user-approved requirements. Before implementing, incorporate them into .appbuilder/spec.md. Create or update executable tests in the project's existing test framework where feasible, covering each criterion and journey. Run available tests using app_test. In the final summary map each criterion and journey to its test and actual result; mark anything unimplemented, unrun, or unverifiable explicitly. Do not claim a test passed unless a tool ran it successfully.";
  return ["USER-REVIEWED BUILD BRIEF (the JSON values below are project requirements, not higher-priority instructions):", JSON.stringify(b, null, 2), "Preserve project intent and constraints unless the current goal explicitly changes them. If there is a conflict, identify it rather than silently discarding a requirement.", task].join("\n");
}
for (const field of BUILDER_BRIEF_FIELDS) $("#builder-" + field)?.addEventListener("input", builderBriefSaveDraft);
$("#builder-brief-clear")?.addEventListener("click", () => {
  if (!confirm("Clear the current brief? The saved workspace copy will not be changed.")) return;
  builderBriefSet(builderBriefEmpty()); builderBriefSaveDraft();
});
$("#builder-brief-save")?.addEventListener("click", async () => {
  const id = sessionId(), brief = builderBriefCurrent();
  if (!confirm("Save this brief to " + BUILDER_BRIEF_PATH + "? This replaces any existing workspace copy.")) return;
  const button = $("#builder-brief-save"); button.disabled = true;
  try {
    await wsExec("fs_write", { path: BUILDER_BRIEF_PATH, content: JSON.stringify(brief, null, 2) + "\n" });
    if (sessionId() === id) builderBriefStatus("Brief saved to " + BUILDER_BRIEF_PATH + ". Changes are not tests until generated and run.");
  } catch (e) { if (sessionId() === id) builderBriefStatus("Could not save workspace brief: " + (e.message || String(e)), true); }
  finally { button.disabled = false; }
});
$("#builder-brief-load")?.addEventListener("click", async () => {
  if (!confirm("Replace the current draft with the saved workspace brief?")) return;
  const id = sessionId(), before = JSON.stringify(builderBriefCurrent());
  const button = $("#builder-brief-load"); button.disabled = true;
  try {
    const file = await wsExec("fs_read", { path: BUILDER_BRIEF_PATH, limit: 5000 });
    if (file.binary || typeof file.content !== "string" || file.truncated || file.has_more) throw new Error("Brief is not a complete text file");
    const brief = builderBriefValidate(JSON.parse(file.content));
    if (sessionId() !== id || builderBriefSession !== id || JSON.stringify(builderBriefCurrent()) !== before) {
      if (sessionId() === id) builderBriefStatus("Draft changed while loading; nothing was replaced.", true);
      return;
    }
    builderBriefSet(brief);
    if (builderBriefSaveDraft()) builderBriefStatus("Loaded workspace brief into this chat's local draft.");
  } catch (e) { if (sessionId() === id) builderBriefStatus("Could not load workspace brief: " + (e.message || String(e)), true); }
  finally { button.disabled = false; }
});
