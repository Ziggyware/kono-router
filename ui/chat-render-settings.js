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
// The single read path for "learning from feedback" — the feedback handlers
// in chat-render.js call this instead of reading the DOM directly, so a
// click never throws on invalid sampling input.
function learningEnabled() {
  const el = $("#plearning");
  return el ? el.checked : true;
}
// Research preferences → a directive merged into the turn. Mirrors how
// work-style/verify derive the behavior directive: the model sees one
// system prompt, so research quality has to ride in it.
function researchDirective() {
  try {
    const p = typeof preferences !== "undefined" ? preferences : {};
    const quality = p.researchQuality || "standard";
    const citations = p.researchCitations !== false;
    const primary = p.researchScope === "primary";
    const parts = [];
    if (quality === "deep") {
      parts.push("Research thoroughly: consult at least two independent sources before answering factual questions, prefer reading primary material in full (official docs, papers, filings, official blogs) over snippets from secondary coverage, cross-check figures and dates, and keep going past the first search for anything load-bearing. If tooling cannot reach an independent source, say so explicitly.");
    }
    if (citations && quality === "deep") parts.push("Every factual claim drawn from the web must carry an inline URL. Label anything you could not verify as unverified rather than stating it as fact.");
    else if (citations) parts.push("When you rely on the web, link your sources inline; if a claim rests on memory alone, say so.");
    if (primary) parts.push("Prefer primary sources over secondary reporting; note it explicitly when only secondary sources exist.");
    return parts.join(" ");
  } catch { return ""; }
}

function generationSettings() {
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
  // Workspace brief (Packet B): the server already honors kono_preamble;
  // the toggle only decides whether the client sends kono_preamble:false.
  const preambleEl = $("#ppreamble");
  const preamble = preambleEl ? preambleEl.checked : true;
  // Acceptance checks (Packet B): one per line, trimmed, empties dropped,
  // capped at 20 — the same cleaning the server applies, so client and
  // server never disagree about what counts as a check.
  const testsEl = $("#ptests");
  const tests = testsEl ? testsEl.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 20) : [];
  // Behavior + modes (§5/§6): one derivation from (selected modes in order
  // + behavior-select overrides). The derived values ARE the request's —
  // rounds, cap, continuations, gate, gate rounds, display detail all come
  // from here, never from a numeric control.
  // Per-component modes (Packet C): when this turn touches a component
  // that has modes assigned, those component modes REPLACE the global
  // modes — override, never union. The behavior selects customize the
  // GLOBAL modes only, so a component turn applies its modes' merged
  // behavior exactly, with no select overrides on top of it.
  const globalModes = typeof readSelectedModes === "function" ? readSelectedModes() : ["build"];
  const storedComponentModes = typeof readComponentModes === "function" ? readComponentModes() : {};
  const detectedComponent = typeof detectActiveComponent === "function" && typeof currentDetectionInput === "function"
    ? detectActiveComponent(currentDetectionInput())
    : null;
  const effective = typeof effectiveModesForTurn === "function"
    ? effectiveModesForTurn({ globalModes, componentModes: storedComponentModes, component: detectedComponent })
    : { modes: globalModes, component: null };
  const modes = effective.modes;
  const componentLabel = effective.component && typeof componentTitle === "function" && typeof getComponentMapSync === "function"
    ? componentTitle(getComponentMapSync(), effective.component)
    : null;
  const derived = typeof deriveSettings === "function"
    ? deriveSettings(modes, effective.component ? {} : overridesFromSelections(modes, currentBehaviorSelections()), undefined, componentLabel ? { componentLabel } : undefined)
    : { modes: ["build"], modeLabels: ["Expand/Build"], tools: "full", toolNames: null, workStyle: "thorough", rounds: 32, autoCap: 32768, continueRounds: 2, verify: "standard", gate: "auto", gateRounds: 6, keepWorking: true, kono_continue: true, showMe: "standard", toolOutputChars: 4000, toolCallsExpanded: false, toolOutputExpanded: false, directive: "", summary: "", custom: false, conflicts: [] };
  return {
    sampling,
    model: $("#cmodel").value.trim() || KONO_CONFIG.models.auto,
    kono_continue: derived.kono_continue,
    kono_continue_rounds: derived.continueRounds,
    rounds: derived.rounds,
    autoCap: derived.autoCap,
    builderTemperature: builderTemperature ?? KONO_CONFIG.generation.builderTemperature,
    builderTokens: builderTokens ?? KONO_CONFIG.generation.builderMaxTokens,
    gate: derived.gate,
    gateRounds: derived.gateRounds,
    runner: $("#prunner") ? $("#prunner").checked : true,
    learning: learningEnabled(),
    workspaceRag: $("#pworkspace-rag") ? $("#pworkspace-rag").checked : true,
    preamble,
    tests,
    showDiffs: true, // diffs render unconditionally; there is no toggle
    component: effective.component,
    componentLabel,
    modes: derived.modes,
    modeLabels: derived.modeLabels,
    tools: derived.tools,
    toolNames: derived.toolNames,
    readOnly: derived.tools === "readonly",
    workStyle: derived.workStyle,
    verify: derived.verify,
    keepWorking: derived.keepWorking,
    showMe: derived.showMe,
    toolOutputChars: derived.toolOutputChars,
    toolCallsExpanded: derived.toolCallsExpanded,
    toolOutputExpanded: derived.toolOutputExpanded,
    directive: [derived.directive, researchDirective()].filter((s) => s && s.trim()).join("\n\n"),
    summary: derived.summary,
    custom: derived.custom,
    conflicts: derived.conflicts,
    researchQuality: typeof preferences !== "undefined" ? (preferences.researchQuality || "standard") : "standard",
  };
}

