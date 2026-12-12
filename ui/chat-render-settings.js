// Validate before adding an assistant turn or dispatching a request.
function optionalSamplingNumber(id, label, min, max, integer = false) {
  const raw = $("#" + id).value.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${label} must be ${integer ? "a whole number" : "a number"} from ${min} to ${max}`);
  }
  return value;
}
function generationSettings() {
  const rounds = Number($("#ptool-rounds").value);
  const continuations = Number($("#pcontinue-rounds").value);
  const budgetCap = Number($("#pbudget-cap").value);
  if (!$("#ptool-rounds").value.trim() || !Number.isInteger(rounds) || rounds < 0 || rounds > 128) throw new Error("Tool rounds must be a whole number from 0 to 128");
  if (!$("#pcontinue-rounds").value.trim() || !Number.isInteger(continuations) || continuations < 0 || continuations > 6) throw new Error("Continuation rounds must be a whole number from 0 to 6");
  if (!Number.isInteger(budgetCap) || budgetCap < 128 || budgetCap > 32768) throw new Error("Automatic output cap must be a whole number from 128 to 32768");

  const sampling = {};
  const numeric = [
    ["ptop-p", "Top-p", 0, 1, false, "top_p"],
    ["pfrequency-penalty", "Frequency penalty", -2, 2, false, "frequency_penalty"],
    ["ppresence-penalty", "Presence penalty", -2, 2, false, "presence_penalty"],
    ["prepetition-penalty", "Repetition penalty", 0, 2, false, "repetition_penalty"],
    ["ptop-k", "Top-k", 1, 500, true, "top_k"],
    ["ptop-a", "Top-a", 0, 1, false, "top_a"],
    ["pmin-p", "Min-p", 0, 1, false, "min_p"],
    ["pseed", "Seed", 0, 2147483647, true, "seed"],
  ];
  for (const [id, label, min, max, integer, field] of numeric) {
    const value = optionalSamplingNumber(id, label, min, max, integer);
    if (value !== undefined) sampling[field] = value;
  }
  const stop = $("#pstop").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (stop.length > 4) throw new Error("Use at most four stop sequences");
  if (stop.some((s) => s.length > 256)) throw new Error("Each stop sequence must be at most 256 characters");
  if (stop.length) sampling.stop = stop;

  const format = $("#pformat").value;
  if (format === "json_object") sampling.response_format = { type: "json_object" };
  const parallel = $("#pparallel-tools").value;
  if (parallel === "true" || parallel === "false") sampling.parallel_tool_calls = parallel === "true";
  const toolChoice = $("#ptool-choice").value;
  if ((toolChoice === "auto" || toolChoice === "required") && !$("#pauto").checked) {
    throw new Error("Enable Router tools before choosing auto or required tool calls");
  }
  if (["auto", "required", "none"].includes(toolChoice)) sampling.tool_choice = toolChoice;

  const reasoningText = $("#preasoning").value.trim();
  if (reasoningText) {
    let parsed;
    try { parsed = JSON.parse(reasoningText); } catch { throw new Error("Reasoning options must be valid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Reasoning options must be a JSON object");
    if (JSON.stringify(parsed).length > 4096) throw new Error("Reasoning options must be at most 4096 characters");
    sampling.reasoning = parsed;
  }

  const biasText = $("#plogit-bias").value.trim();
  if (biasText) {
    let parsed;
    try { parsed = JSON.parse(biasText); } catch { throw new Error("Logit bias must be valid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Logit bias must be a JSON object of token IDs to numeric values");
    const entries = Object.entries(parsed);
    if (entries.length > 256) throw new Error("Logit bias may contain at most 256 token IDs");
    const logitBias = {};
    for (const [tokenId, raw] of entries) {
      const value = raw;
      if (!/^[0-9]+$/.test(tokenId) || typeof value !== "number" || !Number.isFinite(value) || value < -100 || value > 100) {
        throw new Error("Logit bias keys must be token IDs and values must be numbers from -100 to 100");
      }
      logitBias[tokenId] = value;
    }
    sampling.logit_bias = logitBias;
  }

  const builderTemperature = optionalSamplingNumber("p-builder-temperature", "Builder temperature", 0, 2);
  const builderTokens = optionalSamplingNumber("p-builder-max-tokens", "Builder max tokens", 1, 32768, true);
  const gate = ($("#pgate")?.value || "auto");
  const gateRoundsRaw = Number($("#pgate-rounds")?.value || KONO_CONFIG.chatParams["pgate-rounds"] || 6);
  const gateRounds = Number.isInteger(gateRoundsRaw) ? Math.max(1, Math.min(12, gateRoundsRaw)) : 6;
  return {
    sampling,
    kono_continue: $("#pcontinue").checked,
    kono_continue_rounds: continuations,
    rounds,
    builderTemperature: builderTemperature ?? KONO_CONFIG.generation.builderTemperature,
    builderTokens: builderTokens ?? KONO_CONFIG.generation.builderMaxTokens,
    gate: ["auto", "always", "off"].includes(gate) ? gate : "auto",
    gateRounds,
    runner: $("#prunner") ? $("#prunner").checked : true,
    learning: $("#plearning") ? $("#plearning").checked : true,
    workspaceRag: $("#pworkspace-rag") ? $("#pworkspace-rag").checked : true,
    showDiffs: $("#pshow-diffs") ? $("#pshow-diffs").checked : true,
  };
}

