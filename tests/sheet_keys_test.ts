/** Sheet key parser: the user's free-form "API keys" sheet layout →
 *  provider provisioning entries. Fixture values are synthetic — the
 *  parser must never need real key material to be correct. */
import {
  parseSheetKeyRows, providerForKeyShape, providerForLabel,
} from "../engine/sheet-keys.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

// Mirror of the real sheet's row shapes — every value below is SYNTHETIC.
// Never put real key material in a test fixture: it would be committed.
const ROWS: string[][] = [
  ["", "vtwn_synthetic_aaa000111222333444"],                                  // 1 unlabeled VT token
  ["", "vtwn_synthetic_bbb000111222333444"],                                  // 2
  ["", "vtwn_synthetic_ccc000111222333444"],                                  // 3
  ["VT_API_TOKEN", "vtwn_synthetic_ddd000111222333444", "vtwn_synthetic_eee000111222333444"], // 4
  ["ziggyware", "sk_0000syntheticunknownsvc000000"],                           // 5 unknown service
  [],                                                                          // 6
  ["zerolimitai", "zlai_0000000000000000000000000000000000000000000000000000", "https://www.zerolimitai.example/api/v1"], // 7
  ["enter.pollinations.ai", "sk_SYNTHPOLL00000000000000"],                      // 8
  ["", "", "all", "sk-or-v1-syn000111222333,sk-or-v1-syn000211222333,sk-or-v1-syn000311222333,sk-or-v1-syn000411222333,sk-or-v1-syn000511222333"], // 9
  ["open router", "sk-or-v1-syn000611222333", "", "btrsexyunicorn", "sk-or-v1-syn000211222333"], // 10 (dup key in the list)
  ["", "", "", "flus", "sk-or-v1-syn000311222333"],                             // 11 dup
  ["", "sk-or-v1-syn000711222333", "", "mystery", "sk-or-v1-syn000411222333"],   // 12 dup
  ["", "sk-or-v1-syn000111222333", "", "codybear", "sk-or-v1-syn000511222333"],  // 13 dup
  [],                                                                          // 14
  ["gemini api", "API key name", "Key"],                                       // 15 section header
  ["", "API key", "account-syntheticid000001", "", "master-syntheticid000002"],  // 16 id halves
  ["", "API Secret", "secretpart0000000000001", "", "secretpart0000000000002"],  // 17 secret halves
  [],                                                                          // 18
  ["", "account-syntheticid000001:secretpart0000000000001", "account-syntheticid000003"], // 19 combined + split id
  ["", "", "secretpart0000000000003"],                                         // 20 split secret below
  ["", "account-syntheticid000001:secretpart0000000000001"],                    // 21 combined again
  [],                                                                          // 22
  ["openai", "sk-proj-syntheticopenaikey0000000000"],                           // 23
  [],                                                                          // 24
  ["groq", "ziggyware@example.com", "gsk_syntheticgroq0000000001", "", "flus", "gsk_syntheticgroq0000000002"], // 25
  ["", "btrsexxyunicorn@example.com", "gsk_syntheticgroq0000000003"],            // 26
  ["siliconflow", "sk-syntheticflowkey00000000000000000000000000", "", "", "codybear", "gsk_syntheticgroq0000000004"], // 27 groq-shaped key on the siliconflow row
  [],                                                                          // 28
  ["together", "tgp_v1_synthetic0000000000000000000000000"],                    // 29
  [],                                                                          // 30
  ["fireworks", "fw_syntheticfireworks00000"],                                  // 31
  [],                                                                          // 32
  ["apifeeellm", "apf_syntheticapifeee00000"],                                  // 33
  [],                                                                          // 34
  ["CEREBRAS", "csk-syntheticcerebras00000000000000000000000000000"],            // 35
  [],                                                                          // 36
  ["sambanova", "00000000-1111-2222-3333-444444444444"],                        // 37
  [],                                                                          // 38
  ["github", "content reader"],                                                // 39 subsection
  ["", "models chat", "github_pat_SYNTHETIC00000000000000000000000"],            // 40
];

Deno.test("sheet keys: label and shape classification", () => {
  assert(providerForLabel("VT_API_TOKEN") === "valtown", "VT label");
  assert(providerForLabel("open router") === "openrouter", "open router label");
  assert(providerForLabel("enter.pollinations.ai") === "pollinations", "pollinations label");
  assert(providerForLabel("CEREBRAS") === "cerebras", "cerebras label");
  assert(providerForLabel("ziggyware") === "", "unknown label stays empty");
  assert(providerForKeyShape("sk-or-v1-abc") === "openrouter", "sk-or shape");
  assert(providerForKeyShape("gsk_abc123456789012345") === "groq", "gsk shape");
  assert(providerForKeyShape("vtwn_abc123456789012345") === "valtown", "vtwn shape");
  assert(providerForKeyShape("sk_0000syntheticbare00000000000000") === "", "bare sk_ unmapped");
});

Deno.test("sheet keys: full sheet parse — providers, URLs, dedupe, halves folded", () => {
  const { entries, skipped } = parseSheetKeyRows(ROWS);
  const by = new Map(entries.map((e) => [e.provider, e]));

  const vt = by.get("valtown");
  assert(vt && !vt.llm, "valtown recognised as non-llm");
  assert(vt!.keys.length === 5, `5 VT tokens (3 unlabeled + 2 labeled): ${vt!.keys.length}`);

  const or = by.get("openrouter");
  assert(or?.llm, "openrouter llm");
  assert(or!.keys.length === 7, `7 unique openrouter keys (all-row list + per-account, deduped): ${or!.keys.length}`);

  const zl = by.get("zerolimitai");
  assert(zl && zl.keys.length === 1, "zerolimitai key");
  assert(zl!.baseUrl === "https://www.zerolimitai.example/api/v1", `zerolimitai URL captured: ${zl!.baseUrl}`);

  const po = by.get("pollinations");
  assert(po && po.keys.length === 1, "pollinations key from label");

  const ge = by.get("gemini");
  assert(ge, "gemini section");
  assert(ge!.keys.length === 3, `3 combined credentials, halves folded: ${ge!.keys.join(" | ")}`);
  for (const k of ge!.keys) {
    assert(k.includes(":"), `gemini entry is a combined cred: ${k}`);
    assert(/^account-|^master-/.test(k), `combined cred keeps its id prefix: ${k}`);
  }

  const oa = by.get("openai");
  assert(oa && oa.keys.length === 1 && oa.keys[0].startsWith("sk-proj-"), "openai sk-proj key");

  const gr = by.get("groq");
  assert(gr && gr.keys.length === 4, `4 groq keys (incl. the gsk-shaped key on the siliconflow row): ${gr!.keys.length}`);

  const sf = by.get("siliconflow");
  assert(sf && sf.keys.length === 1, `siliconflow keeps only its own key: ${sf!.keys.join(",")}`);

  for (const [prov, n] of [["together", 1], ["fireworks", 1], ["apifeeellm", 1], ["cerebras", 1], ["sambanova", 1]] as const) {
    assert(by.get(prov)?.keys.length === n, `${prov} keys`);
  }

  const gh = by.get("github-models");
  assert(gh && gh.keys.length === 1 && gh.keys[0].startsWith("github_pat_"), "github PAT → github-models");

  const zig = skipped.find((s) => s.label === "ziggyware");
  assert(zig && zig.reason.includes("no known provider"), `ziggyware reported, not guessed: ${zig?.reason}`);
});

Deno.test("sheet keys: unlabeled rows fall back to key shape only", () => {
  const { entries, skipped } = parseSheetKeyRows([
    ["", "gsk_shapeonlykey12345678"],
    ["", "mysterykeywithnoshape12345"],
  ]);
  const gr = entries.find((e) => e.provider === "groq");
  assert(gr && gr.keys.length === 1, "shape-only placement");
  assert(skipped.some((s) => s.values.includes("mysterykeywithnoshape12345")), "unshapeable key reported");
});

Deno.test("sheet keys: parse is total — empty and malformed rows never throw", () => {
  const weird: unknown[][] = [
    [], [null, undefined, 42, true], ["", ""],
    ["openrouter", { evil: "object" }],
    ["", "sk-or-v1-" + "x".repeat(600)],
  ];
  const r = parseSheetKeyRows(weird);
  assert(Array.isArray(r.entries) && Array.isArray(r.skipped), "structured result");
});
