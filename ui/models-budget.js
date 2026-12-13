// Use the smallest advertised context; provider metadata is only a hint.
function modelContext(models, id) {
  const contexts = models.filter((m) => m.id === id).map((m) => Number(m.context_window)).filter((n) => Number.isFinite(n) && n > 0);
  return contexts.length ? Math.min(...contexts) : null;
}
function estimatePromptTokens(messages, system, toolsText = "") {
  // Byte-based approximation, not a tokenizer. Images have unknown cost.
  const text = JSON.stringify({ system, tools: toolsText, messages: messages.map((m) => ({ ...wire(m), content: textOf(m.content) })) });
  return Math.ceil(new TextEncoder().encode(text).length / 3) + 32 * messages.length;
}
function automaticBudget(context, estimatedInput, cap = KONO_CONFIG.generation.automaticBudgetCap) {
  if (!context) return undefined;
  const ceiling = Math.max(128, Math.min(32768, Math.round(Number(cap) || KONO_CONFIG.generation.automaticBudgetCap)));
  const reserve = Math.max(KONO_CONFIG.generation.contextReserveTokens, context * KONO_CONFIG.generation.contextReserveRatio);
  // Floor at 512 (not 1): in a long conversation the raw
  // context-estimate-reserve can go <= 0 and previously produced a
  // 1-token max_tokens, silently lobotomising the reply. 512 still
  // fits most contexts; providers truncate/error only beyond them.
  return Math.max(Math.min(512, ceiling), Math.min(ceiling, Math.floor(context - estimatedInput - reserve)));
}
function chatTokenBudget(messages, system, cap = KONO_CONFIG.generation.automaticBudgetCap) {
  const raw = $("#pmax").value.trim();
  if (raw) return Number(raw);
  return automaticBudget(modelContext(catalog, $("#cmodel").value.trim()), estimatePromptTokens(messages, system, ""), cap);
}
// The automatic output cap comes from the work style (§5), not a control.
function currentAutoCap() {
  if (typeof deriveSettings === "function" && typeof readSelectedModes === "function" && typeof overridesFromSelections === "function" && typeof currentBehaviorSelections === "function") {
    return deriveSettings(readSelectedModes(), overridesFromSelections(readSelectedModes(), currentBehaviorSelections())).autoCap;
  }
  return KONO_CONFIG.generation.automaticBudgetCap;
}
function updateModelHint() {
  const id = $("#cmodel").value.trim(), context = modelContext(catalog, id);
  const draft = $("#cinput").value.trim();
  const estimated = estimatePromptTokens(draft ? [...conv.messages, { role: "user", content: draft }] : conv.messages, $("#psys").value, "");
  const budget = automaticBudget(context, estimated, currentAutoCap());
  $("#model-hint").textContent = context ? `Estimated context: ${kfmt(context)} tokens · capabilities and context may vary by provider.` : "Context unknown for this ID or lane. Capability metadata is estimated.";
  const raw = $("#pmax").value.trim();
  let note = raw ? `Manual output limit: ${raw} tokens.` : budget ? `Auto output budget: up to ${budget} tokens.` : "Auto: provider decides the output limit.";
  if (context && estimated + (raw ? Number(raw) || 0 : budget || 0) > context) note += " Estimated input and output exceed context; shorten the conversation.";
  $("#token-hint").textContent = `${note} Input estimate: ~${estimated} tokens (images and automatic router tools excluded). Provider output limits may be lower.`;
}
