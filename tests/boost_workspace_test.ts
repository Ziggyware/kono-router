import { executeTool } from "../tools.ts";
import { parsePixels, pixelView } from "../toolbox/pixels.ts";
import type { Json } from "../toolbox/types.ts";
function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
function obj(v: unknown): Json { assert(v && typeof v === "object" && !Array.isArray(v), "expected object"); return v as Json; }
async function run(name: string, args: Json, namespace: string, admin = false): Promise<Json> {
  const r = await executeTool(name, args, { caps: { namespace }, admin });
  if (!r.ok) throw new Error(r.error);
  return obj(r.result);
}
Deno.test("ws_check candidate validates the real project without writes and refuses stale/hostile input", async () => {
  const ns = crypto.randomUUID();
  const initial = 'export const total: number = 1;\n';
  await run('fs_write', { path: 'main.ts', content: initial }, ns);
  await run('fs_write', { path: 'consumer.ts', content: 'import { total } from "./main.ts"; export const doubled = total * 2;' }, ns);
  const original = await run('fs_read', { path: 'main.ts' }, ns);
  const listing = await run('fs_list', {}, ns);
  const candidate = { path: 'main.ts', content: 'export const other = 2;', expect_sha256: original.sha256 };
  const bad = await run('ws_check', { candidate }, ns);
  assert(typeof bad.errors === "number" && bad.errors > 0, 'cross-file missing export must be diagnosed');
  assert(bad.sig === listing.sig && obj(bad.candidate).path === 'main.ts', 'dry run retains actual workspace signature');
  const good = await run('ws_check', { candidate: { ...candidate, content: initial.replace('1', '2') } }, ns);
  assert(good.errors === 0 && !obj(good.semantic).skipped, 'valid replacement gets complete semantic checking');
  for (const c of [{ ...candidate, expect_sha256: 'stale' }, { ...candidate, path: '../main.ts' }, { ...candidate, content: 'x'.repeat(16001) }]) {
    const r = await executeTool('ws_check', { candidate: c }, { caps: { namespace: ns } });
    assert(!r.ok, 'hostile/stale candidate must fail');
  }
  const after = await run('fs_read', { path: 'main.ts' }, ns);
  assert(after.content === initial && after.sha256 === original.sha256, 'dry-run never mutates source');
  assert((await run('fs_list', {}, ns)).sig === listing.sig, 'dry-run never mutates manifests');
});
Deno.test("pixel reports validate RGBA/coordinates, derive hex and retain stale/unverified provenance", async () => {
  const ns = crypto.randomUUID();
  await run('fs_write', { path: 'index.html', content: '<h1>Hello</h1>' }, ns);
  const sig = (await run('fs_list', {}, ns)).sig;
  assert(typeof sig === "string", "expected workspace signature");
  const pixels = { status: 'sampled', source: 'uploaded-image', sig, page: 'index.html', at: Date.now(), width: 4, height: 4, samples: [{ name: 'center', x: 1, y: 1, rgba: [17, 34, 51, 255], hex: '#ffffff' }], note: 'User screenshot' };
  await run('app_report', { sig, page: 'index.html', pixels }, ns, true);
  const debug = await run('app_debug', { wait_ms: 0 }, ns);
  const dp = obj(obj(debug.runtime).pixels);
  assert(Array.isArray(dp.samples), "expected samples");
  assert(dp.status === 'reported-image' && obj(dp.samples[0]).hex === '#112233', 'server derives hex from actual reported RGBA; upload stays unverified');
  assert(typeof dp.provenance === 'string' && dp.provenance.includes('unverified'), 'capture provenance is explicit');
  const parsed = parsePixels(pixels);
  assert(pixelView(parsed, 'different').status === 'stale', 'signature changes invalidate samples');
  assert(pixelView(parsed, sig, undefined, pixels.at + 30001).status === 'stale', 'old captures stay stale');
  assert(pixelView(undefined, sig).status === 'unavailable', 'missing capture must not fabricate color');
  for (const invalid of [{ ...pixels, width: 0 }, { ...pixels, samples: [{ ...pixels.samples[0], x: 4 }] }, { ...pixels, samples: [{ ...pixels.samples[0], rgba: [256, 0, 0, 255] }] }, { ...pixels, samples: Array(46).fill(pixels.samples[0]) }]) {
    let rejected = false;
    try { parsePixels(invalid); } catch { rejected = true; }
    assert(rejected, 'invalid image/sample must be rejected');
  }
});
