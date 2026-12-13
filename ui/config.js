// Shared browser defaults. User overrides live in the persisted chat `params` object;
// this module is the single source for values used before an override exists.
const KONO_MODEL_LANES = Object.freeze({
  auto: "free:auto",
  fast: "free:fast",
  smart: "free:smart",
  code: "free:code",
  reasoning: "free:reasoning",
  tools: "free:tools",
});
const KONO_GENERATION_DEFAULTS = Object.freeze({
  temperature: 0.7,
  automaticBudgetCap: 32768,
  contextReserveTokens: 512,
  contextReserveRatio: 0.05,
  toolRounds: 32,
  continuationRounds: 2,
  builderTemperature: 0.2,
  builderMaxTokens: 32768,
});
const KONO_IMAGE_DEFAULTS = Object.freeze({
  size: "1024x1024",
  count: 1,
  maxCount: 4,
  steps: 20,
  cfgScale: 7,
  samplerName: "k_euler",
});
const KONO_CONFIG = Object.freeze({
  models: Object.freeze({
    ...KONO_MODEL_LANES,
    lanes: Object.freeze([KONO_MODEL_LANES.auto, KONO_MODEL_LANES.fast, KONO_MODEL_LANES.smart, KONO_MODEL_LANES.code, KONO_MODEL_LANES.reasoning]),
  }),
  generation: KONO_GENERATION_DEFAULTS,
  images: KONO_IMAGE_DEFAULTS,
  chatParams: Object.freeze({
    ptemp: String(KONO_GENERATION_DEFAULTS.temperature),
    pmax: "",
    peffort: "",
    psys: "",
    pstream: true,
    pauto: true,
    "ptop-p": "",
    "pfrequency-penalty": "",
    "ppresence-penalty": "",
    "prepetition-penalty": "",
    "ptop-k": "",
    "ptop-a": "",
    "pmin-p": "",
    pseed: "",
    pstop: "",
    pformat: "text",
    "plogit-bias": "",
    "pparallel-tools": "default",
    "ptool-choice": "default",
    preasoning: "",
    // Behavior choices (§5): work style / keep working / verify / show me.
    // The low-level values they derive (rounds, cap, continuations, gate,
    // gate rounds, display detail) are NOT stored as params anymore.
    "pwork-style": "thorough",
    "pkeep-working": true,
    "pverify": "standard",
    "pshow-me": "standard",
    "ptext-size": "normal",
    "pcode-wrap": false,
    "p-builder-temperature": String(KONO_GENERATION_DEFAULTS.builderTemperature),
    "p-builder-max-tokens": String(KONO_GENERATION_DEFAULTS.builderMaxTokens),
    // AI feature controls
    "prunner": true,
    "plearning": true,
    "pworkspace-rag": true,
    "ppreamble": true,
    "ptests": "",
    "pauto-fix": true,
    "pimage-size": KONO_IMAGE_DEFAULTS.size,
    "pimage-count": String(KONO_IMAGE_DEFAULTS.count),
  }),
});
