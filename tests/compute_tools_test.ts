// deno-lint-ignore-file no-explicit-any
/** Deterministic compute toolbox regressions. */
import { executeTool, type ToolExecutionOk } from "../tools.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function run(name: string, args: unknown): Promise<any> {
  const exec = await executeTool(name, args);
  if (!exec.ok) {
    throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  }
  return (exec as ToolExecutionOk).result;
}

// ---------------------------------------------------------------------------
// 2. Deterministic compute
// ---------------------------------------------------------------------------

Deno.test("calculate: exact arithmetic, functions, batching and statistics", async () => {
  assert(
    (await run("calculate", { expression: "(23 * 19) + 14" })).value === 451,
    "precedence",
  );
  assert(
    (await run("calculate", { expression: "2^10 + 1" })).value === 1025,
    "power",
  );
  assert(
    (await run("calculate", { expression: "-3^2" })).value === -9,
    "unary binds looser than ^",
  );
  assert(
    (await run("calculate", { expression: "0.1 + 0.2" })).value === 0.3,
    "float dust is not shown",
  );
  assert(
    (await run("calculate", { expression: "sin(30)", angle: "deg" })).value ===
      0.5,
    "degree mode",
  );
  assert(
    (await run("calculate", { expression: "gcd(84, 30)" })).value === 6,
    "gcd",
  );
  assert(
    (await run("calculate", { expression: "fact(6) + norm_cdf(0)" })).value ===
      720.5,
    "factorial + erf",
  );
  assert(
    (await run("calculate", {
      expression: "2*x + y",
      variables: { x: 3, y: 4 },
    })).value === 10,
    "variables",
  );
  const batch = await run("calculate", { expressions: ["1+1", "2+"] });
  assert(
    batch.count === 2 && batch.results[0].value === 2,
    "batch evaluates independently",
  );
  assert(
    typeof batch.results[1].error === "string",
    "per-expression errors are values, not failures",
  );
  const nan = await run("calculate", { expression: "sqrt(-1)" });
  assert(
    Number.isNaN(nan.value) && String(nan.note).includes("non-finite"),
    `NaN is reported, not thrown: ${JSON.stringify(nan)}`,
  );

  const stats = await run("calculate", {
    values: [3, 5, 7, 9, 100],
    quantiles: [0.5, 0.95],
  });
  assert(
    stats.median === 7 && stats.mean === 24.8,
    `stats ${JSON.stringify(stats)}`,
  );
  assert(stats.outliers.values.includes(100), "Tukey outlier");
  assert(stats.quantiles.p50 === 7, "type-7 quantile");
  assert(
    (await run("calculate", { expression: "nope(1)" })).error.includes(
      "unknown function",
    ),
    "grammar is closed",
  );
});

Deno.test("data: JSONPath, conversion, reshaping and validation", async () => {
  const doc = {
    store: { books: [{ title: "A", price: 5 }, { title: "B", price: 25 }] },
  };
  assert(
    (await run("data", {
      op: "query",
      data: doc,
      path: "$.store.books[1].title",
    })).value === "B",
    "index path",
  );
  assert(
    (await run("data", {
      op: "query",
      data: doc,
      path: "$.store.books[*].price",
    })).count === 2,
    "wildcard",
  );
  const filter = await run("data", {
    op: "query",
    data: doc,
    path: "$.store.books[?(@.price>10)].title",
  });
  assert(
    JSON.stringify(filter.value) === '"B"' || filter.value === "B",
    `filter ${JSON.stringify(filter)}`,
  );
  assert(
    (await run("data", {
      op: "query",
      data: { a: { id: 1 }, b: { id: 2 } },
      path: "$..id",
    })).count === 2,
    "recursive descent",
  );

  const csv = await run("data", {
    op: "convert",
    data: [{ a: 1, b: 2 }, { a: 3, b: 4 }],
    to: "csv",
  });
  assert(csv.value === "a,b\n1,2\n3,4", `csv ${csv.value}`);
  const back = await run("data", {
    op: "convert",
    data: "a,b\n1,2",
    from: "csv",
    to: "json",
  });
  assert(
    Array.isArray(back.value) && back.value[0].a === "1",
    `csv->json ${JSON.stringify(back.value)}`,
  );

  const grouped = await run("data", {
    op: "transform",
    data: [{ k: "a", v: 1 }, { k: "b", v: 2 }, { k: "a", v: 3 }],
    group_by: "k",
  });
  assert(
    grouped.groups === 2 && grouped.value.a.length === 2,
    `group ${JSON.stringify(grouped).slice(0, 200)}`,
  );
  const sorted = await run("data", {
    op: "transform",
    data: [{ n: 3 }, { n: 1 }, { n: 2 }],
    sort_by: "n",
    limit: 2,
  });
  assert(sorted.value[0].n === 1 && sorted.value.length === 2, "sort + limit");
  const picked = await run("data", {
    op: "transform",
    data: { a: 1, b: 2, c: { d: 3 } },
    pick: ["a", "c.d"],
  });
  assert(
    picked.value["a"] === 1 && picked.value["c.d"] === 3,
    `pick ${JSON.stringify(picked.value)}`,
  );

  const valid = await run("data", {
    op: "validate",
    data: { n: "5" },
    schema: {
      type: "object",
      properties: { n: { type: "integer" } },
      required: ["n"],
    },
  });
  assert(
    valid.valid === true && valid.value.n === 5,
    `validate ${JSON.stringify(valid)}`,
  );
  const invalid = await run("data", {
    op: "validate",
    data: { n: "x" },
    schema: {
      type: "object",
      properties: { n: { type: "integer" } },
      required: ["n"],
    },
  });
  assert(
    invalid.valid === false && invalid.issues.length > 0,
    "invalid payload reports issues, not a crash",
  );
});

Deno.test("text: extraction, similarity, diff, replace, template, summary, stats", async () => {
  const emails = await run("text", {
    op: "extract",
    text: "mail a@b.co and c@d.io",
    kind: "emails",
  });
  assert(
    emails.count === 2 && emails.matches[0].value === "a@b.co",
    "email preset",
  );
  const grouped = await run("text", {
    op: "extract",
    text: "id=42 name=bob",
    pattern: "id=(\\d+)",
    flags: "g",
  });
  assert(grouped.matches[0].groups[0] === "42", "capture groups");

  const sim = await run("text", {
    op: "similarity",
    text: "gpt-4o-mini",
    candidates: ["gpt-4o", "claude-3-5-sonnet", "gpt-4o-mini-2024"],
  });
  assert(
    sim.best.candidate === "gpt-4o-mini-2024",
    `similarity ${JSON.stringify(sim.best)}`,
  );
  assert(
    sim.ranked[2].candidate === "claude-3-5-sonnet",
    "ranking is complete",
  );
  const embeddingSim = await run("text", {
    op: "similarity",
    text: "alpha beta gamma",
    candidates: ["completely unrelated terms", "alpha beta gamma"],
    algorithm: "embedding",
  });
  assert(
    embeddingSim.best.candidate === "alpha beta gamma" &&
      embeddingSim.best.embedding_cosine === 1,
    "embedding mode uses vector cosine, not a lexical blend",
  );

  const diff = await run("text", {
    op: "diff",
    text: "a\nb\nc",
    other: "a\nB\nc",
  });
  assert(
    diff.added === 1 && diff.removed === 1 && diff.identical === false,
    `diff ${JSON.stringify(diff)}`,
  );

  const replaced = await run("text", {
    op: "replace",
    text: "a1 b2",
    pattern: "([a-z])(\\d)",
    replacement: "$2$1",
  });
  assert(replaced.text === "1a 2b", `replace ${replaced.text}`);

  const tpl = await run("text", {
    op: "template",
    text: "hi {{ user.name }} / {{ missing }}",
    vars: { user: { name: "ada" } },
  });
  assert(
    tpl.text === "hi ada / " && tpl.missing.includes("missing"),
    `template ${JSON.stringify(tpl)}`,
  );

  const summary = await run("text", {
    op: "summarize",
    text: ("Alpha beta gamma. ".repeat(40)) +
      "The thesis is that retrieval beats context stuffing. " +
      ("Delta epsilon. ".repeat(40)),
    max_chars: 200,
  });
  assert(
    summary.summary_chars <= 200 && summary.compression < 0.5,
    "summary respects the budget",
  );

  const stats = await run("text", {
    op: "stats",
    text: "One two. Three four five.",
  });
  assert(
    stats.words === 5 && stats.sentences === 2 && stats.estimated_tokens > 0,
    `stats ${JSON.stringify(stats)}`,
  );
});

Deno.test("time: now, parse, add, diff and IANA zones", async () => {
  const now = await run("time", { op: "now", zone: "UTC" });
  assert(now.iso.endsWith("Z") && now.epoch_ms > 1_700_000_000_000, "now");
  const ny = await run("time", {
    op: "convert",
    value: "2026-07-01T12:00:00Z",
    zone: "America/New_York",
  });
  assert(
    ny.utc_offset === "-04:00" && ny.local === "2026-07-01T08:00:00",
    `zone ${JSON.stringify(ny)}`,
  );
  const added = await run("time", {
    op: "add",
    value: "2026-11-04T12:00:00Z",
    duration: "2h30m",
  });
  assert(added.iso === "2026-11-04T14:30:00.000Z", `add ${added.iso}`);
  assert(
    (await run("time", {
      op: "add",
      value: "2026-11-04T00:00:00Z",
      duration: "P1DT2H",
    })).iso === "2026-11-05T02:00:00.000Z",
    "ISO duration",
  );
  assert(
    (await run("time", {
      op: "add",
      value: "2026-11-04T12:00:00Z",
      duration: "-90m",
    })).iso === "2026-11-04T10:30:00.000Z",
    "negative durations subtract",
  );
  const invalidDuration = await executeTool("time", {
    op: "add",
    value: "now",
    duration: "2h nonsense",
  });
  assert(
    !invalidDuration.ok &&
      /cannot parse `duration`/.test(invalidDuration.error),
    "junk after a duration is not silently ignored",
  );
  const diff = await run("time", {
    op: "diff",
    value: "2026-11-04T00:00:00Z",
    other: "2026-11-05T06:30:00Z",
    unit: "h",
  });
  assert(
    diff.value === 30.5 && diff.human === "1d 6h",
    `diff ${JSON.stringify(diff)}`,
  );
  assert(
    (await run("time", { op: "parse", value: "1793793600" })).epoch_s ===
      1793793600,
    "epoch seconds guessed",
  );
  const beforeAgo = Date.now();
  const ago = await run("time", { op: "parse", value: "2 hours ago" });
  assert(
    ago.epoch_ms >= beforeAgo - 2 * 3_600_000 &&
      ago.epoch_ms <= beforeAgo - 2 * 3_600_000 + 1000,
    "ago expressions go backward",
  );
  const badZone = await executeTool("time", {
    op: "now",
    zone: "America/Not_A_Real_City",
  });
  assert(
    !badZone.ok && /invalid IANA time zone/.test(badZone.error),
    "invalid zones do not silently fall back to UTC",
  );
  const bad = await executeTool("time", {
    op: "parse",
    value: "sometime last tuesday",
  });
  assert(
    !bad.ok && /cannot parse instant/.test(bad.error),
    "unparseable instants fail loudly",
  );
});

Deno.test("crypto: digests, HMAC, ids, encodings and JWTs", async () => {
  const sha = await run("crypto", {
    op: "digest",
    data: "abc",
    algorithm: "sha-256",
  });
  assert(
    sha.hex ===
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    `sha256 ${sha.hex}`,
  );
  assert(
    sha.base64 === "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=",
    "base64 output",
  );
  assert(
    sha.encoding === "hex" && sha.digest === sha.hex,
    "the selected digest output is returned explicitly",
  );
  const base64Sha = await run("crypto", {
    op: "digest",
    data: "abc",
    algorithm: "sha-256",
    output: "base64",
  });
  assert(
    base64Sha.encoding === "base64" && base64Sha.digest === sha.base64,
    "output selects the digest field",
  );
  const mac = await run("crypto", {
    op: "hmac",
    data: "The quick brown fox jumps over the lazy dog",
    key: "key",
    algorithm: "sha-256",
  });
  assert(
    mac.hex ===
      "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    `hmac ${mac.hex}`,
  );
  const badMac = await executeTool("crypto", {
    op: "hmac",
    data: "x",
    key: "key",
    algorithm: "md5",
  });
  assert(
    !badMac.ok && /unsupported HMAC algorithm/.test(badMac.error),
    "unsupported HMAC algorithms do not silently fall back to SHA-256",
  );

  const ids = await run("crypto", { op: "id", id_kind: "uuid7", count: 3 });
  assert(
    ids.ids.length === 3 &&
      ids.ids.every((id: string) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
          .test(id)
      ),
    "uuidv7 shape",
  );
  const ul = await run("crypto", { op: "id", id_kind: "ulid" });
  assert(/^[0-9A-HJKMNP-TV-Z]{26}$/.test(ul.id), `ulid ${ul.id}`);

  assert(
    (await run("crypto", { op: "encode", data: "hello ✓", encoding: "base64" }))
      .result === "aGVsbG8g4pyT",
    "base64 encode",
  );
  assert(
    (await run("crypto", {
      op: "decode",
      data: "aGVsbG8g4pyT",
      encoding: "base64",
    })).result === "hello ✓",
    "base64 decode",
  );
  assert(
    (await run("crypto", { op: "encode", data: "a b", encoding: "url" }))
      .result === "a%20b",
    "url encode",
  );
  assert(
    (await run("crypto", { op: "decode", data: "a%20b", encoding: "url" }))
      .result === "a b",
    "url decode",
  );

  const signed = await run("crypto", {
    op: "jwt_sign",
    payload: { sub: "42", name: "ada" },
    secret: "s3cret",
  });
  const decoded = await run("crypto", { op: "jwt_decode", data: signed.token });
  assert(
    decoded.payload.sub === "42" && decoded.header.alg === "HS256",
    `jwt ${JSON.stringify(decoded)}`,
  );

  const signed512 = await run("crypto", {
    op: "jwt_sign",
    payload: { sub: "42" },
    secret: "s3cret",
    algorithm: "HS512",
  });
  const [header, payload, signature] = signed512.token.split(".");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("s3cret"),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const expected = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${header}.${payload}`),
    ),
  );
  const signatureBase64 = signature.replace(/-/g, "+").replace(/_/g, "/");
  const actual = Uint8Array.from(
    atob(signatureBase64 + "=".repeat((4 - signatureBase64.length % 4) % 4)),
    (char) => char.charCodeAt(0),
  );
  assert(
    actual.length === expected.length &&
      actual.every((byte, i) => byte === expected[i]),
    "HS512 header and HMAC digest use the same SHA-512 algorithm",
  );
  assert(
    (await run("crypto", { op: "jwt_decode", data: signed512.token })).header
      .alg === "HS512",
    "HS512 token header",
  );
});
