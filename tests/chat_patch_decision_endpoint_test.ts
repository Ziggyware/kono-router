// Acceptance tests — patch-decision endpoint (visibility-and-control packet).
// POST /v1/chat/runs/:id/patch-decision records the user's apply/reject for
// a held patch; the streaming loop polls that record (routes/chat/patch-gate.ts).
// Owner-checked like the other run endpoints: a foreign owner sees 404.
//
// Run: deno test --unstable-kv -A tests/chat_patch_decision_endpoint_test.ts
import { app } from "../main.ts";
import { readPatchDecision } from "../routes/chat/patch-gate.ts";
import { saveRunCheckpoint } from "../routes/chat/checkpoint.ts";
import { ownerKey } from "../routes/protocols/shared.ts";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};

const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const BASE = "https://router.test";
let seq = 0;
const session = () => `patch-decision-test-${Date.now()}-${seq++}`;
const runId = () => `test-run-${crypto.randomUUID()}`;

function req(method: string, path: string, sess?: string, body?: unknown): Request {
  const headers: Record<string, string> = {};
  const routerKey = Deno.env.get("ROUTER_API_KEY");
  if (routerKey) headers.authorization = `Bearer ${routerKey}`;
  if (sess) headers["x-kono-session"] = sess;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(BASE + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function ownerFor(sess: string): Promise<string> {
  const key = Deno.env.get("ROUTER_API_KEY");
  return await ownerKey({ req: { header: (n: string) => n === "authorization" && key ? `Bearer ${key}` : n === "x-kono-session" ? sess : undefined } });
}

async function seedRun(sess: string): Promise<string> {
  const id = runId();
  const saved = await saveRunCheckpoint({
    runId: id,
    owner: await ownerFor(sess),
    claim: crypto.randomUUID(),
    status: "checkpointed",
    model: "free:auto",
    messages: [{ role: "user", content: "patch the config" }],
    toolRound: 1,
    streamedText: "",
    tried: [],
    seenCalls: [],
    pendingToolCalls: [],
    stallRounds: 0,
    gateRounds: 0,
    lengthTurns: 0,
    lastEventSeq: 1,
  });
  assert(saved.ok, `seed save ok: ${saved.reason ?? ""}`);
  return id;
}

test("patch-decision: apply records the decision the held loop will read", async () => {
  const sess = session();
  const id = await seedRun(sess);
  const res = await app.fetch(req("POST", `/v1/chat/runs/${id}/patch-decision`, sess, { call_id: "call_1", decision: "apply" }));
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  assert(body.decision === "apply" && body.call_id === "call_1" && body.run_id === id, `body wrong: ${JSON.stringify(body)}`);
  assert((await readPatchDecision(id, "call_1")) === "apply", "the loop must read back apply");
});

test("patch-decision: reject records too; latest word wins", async () => {
  const sess = session();
  const id = await seedRun(sess);
  await app.fetch(req("POST", `/v1/chat/runs/${id}/patch-decision`, sess, { call_id: "call_2", decision: "apply" }));
  const res = await app.fetch(req("POST", `/v1/chat/runs/${id}/patch-decision`, sess, { call_id: "call_2", decision: "reject" }));
  assert(res.status === 200, `expected 200, got ${res.status}`);
  assert((await readPatchDecision(id, "call_2")) === "reject", "latest decision wins");
});

test("patch-decision: unknown run is 404; foreign owner sees no run", async () => {
  const sess = session();
  const missing = await app.fetch(req("POST", `/v1/chat/runs/${runId()}/patch-decision`, sess, { call_id: "c", decision: "apply" }));
  assert(missing.status === 404, `unknown run must be 404, got ${missing.status}`);
  const id = await seedRun(sess);
  const foreign = await app.fetch(req("POST", `/v1/chat/runs/${id}/patch-decision`, session(), { call_id: "c", decision: "apply" }));
  assert(foreign.status !== 200, `foreign owner must not decide, got ${foreign.status}`);
  assert((await readPatchDecision(id, "c")) === null, "foreign decision must not land");
});

test("patch-decision: bad decision or missing call id is 400, nothing recorded", async () => {
  const sess = session();
  const id = await seedRun(sess);
  for (const body of [{ call_id: "c", decision: "maybe" }, { decision: "apply" }, { call_id: "c" }]) {
    const res = await app.fetch(req("POST", `/v1/chat/runs/${id}/patch-decision`, sess, body));
    assert(res.status === 400, `bad body ${JSON.stringify(body)} must be 400, got ${res.status}`);
  }
  assert((await readPatchDecision(id, "c")) === null, "no invalid decision may land");
});
