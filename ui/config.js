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
  automaticBudgetCap: 4096,
  contextReserveTokens: 512,
  contextReserveRatio: 0.05,
  toolRounds: 16,
  continuationRounds: 2,
  pluginMaxTokens: 1024,
  architectTemperature: 0.2,
});
const KONO_CONFIG = Object.freeze({
  models: Object.freeze({
    ...KONO_MODEL_LANES,
    lanes: Object.freeze([KONO_MODEL_LANES.auto, KONO_MODEL_LANES.fast, KONO_MODEL_LANES.smart, KONO_MODEL_LANES.code, KONO_MODEL_LANES.reasoning]),
  }),
  generation: KONO_GENERATION_DEFAULTS,
  chatParams: Object.freeze({
    pmodel: KONO_MODEL_LANES.auto,
    ptemp: String(KONO_GENERATION_DEFAULTS.temperature),
    pmax: "",
    peffort: "",
    psys: "",
    pstream: true,
    pauto: true,
    "ptop-p": "",
    "ptool-rounds": String(KONO_GENERATION_DEFAULTS.toolRounds),
    pcontinue: true,
    "pcontinue-rounds": String(KONO_GENERATION_DEFAULTS.continuationRounds),
    "ptext-size": "normal",
    "pcode-wrap": false,
    "pbudget-cap": String(KONO_GENERATION_DEFAULTS.automaticBudgetCap),
  }),
});
