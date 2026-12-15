import { operationalNumber } from "./engine/operational-settings.ts";
// kv-store.ts — external KV backend for state.ts, backed by libSQL (Turso).
//
// Why this exists: Deno KV only lives where the Deno runtime hosts it. On a
// host with no Deno KV and no durable disk (free container tiers, serverless
// runners), the router used to fall back to the volatile in-memory store and
// lost conversations, forged tools, workspace files and learning state on
// every restart. This backend implements the exact six-operation surface the
// router uses (get/getMany/set/delete/list/atomic + close) against a hosted
// libSQL database, so state survives independently of the app host.
//
// Selection (state.ts): used when TURSO_DATABASE_URL (or KONO_TURSO_URL) is
// set; TURSO_AUTH_TOKEN (or KONO_TURSO_TOKEN) carries the database token.
// Otherwise state.ts keeps its previous behaviour (Deno KV, then memory).
//
// Storage mapping:
//   kono_kv(k TEXT PRIMARY KEY, kj TEXT, v TEXT, ver INTEGER, exp INTEGER)
//   k   — order-preserving encoding of the key (below); the PRIMARY KEY range
//         scan is what makes prefix list cheap in row-read accounting.
//   kj  — JSON.stringify(key), returned verbatim on reads.
//   v   — JSON.stringify(value).
//   ver — per-row version counter, bumped on every write; surfaced as the
//         Deno-style versionstamp string and compared by atomic check().
//   exp — expiry as epoch ms (NULL = no TTL); expired rows read as absent,
//         matching the memory fallback's lazy expiry.
//
// Key encoding: each part is stringified, NUL-escaped (\0 -> \0\1), and the
// parts are joined and terminated with \0\0. A tuple prefix therefore encodes
// to a string prefix of every extension's encoding, so a prefix list is the
// range [enc(prefix), enc(prefix) with the final \0 raised to \1). Ordering
// is bytewise on the encoding — identical to element-wise string ordering for
// the id/path/timestamp keys this router uses.
//
// Retries: transient transport failures (dropped TLS connections, edge 5xx)
// are a fact of life for a network-backed store, so every operation retries
// with backoff. That is safe here: reads are reads, set is an upsert, delete
// is a delete, and an atomic commit whose response was lost re-runs its
// checks on the next attempt — if the first attempt actually landed, the
// versionstamps no longer match and it reports { ok: false }, which the
// callers' CAS retry loops already handle.

import { createClient } from "@libsql/client/http";
import type { Client, InStatement } from "@libsql/client/http";

const SEP = "\u0000\u0000";

export function encodeKey(key: readonly unknown[]): string {
  return key.map((p) => String(p).replaceAll("\u0000", "\u0000\u0001")).join(SEP) + SEP;
}

export function keyPrefixRange(prefix: readonly unknown[]): { lo: string; hi: string } {
  const lo = encodeKey(prefix);
  return { lo, hi: lo.slice(0, -1) + "\u0001" };
}

export interface KvListSelector {
  prefix?: readonly unknown[];
  start?: readonly unknown[];
  end?: readonly unknown[];
  limit?: number;
  reverse?: boolean;
}

export interface KvListOptions {
  limit?: number;
  reverse?: boolean;
  batchSize?: number;
  /** Exact key depth to return. Lets a caller page only the manifest
   *  rows of a subtree (depth 2) without downloading every chunk
   *  payload below them (depth 5) — the filter runs server-side on
   *  the JSON key column. Backends that ignore this option stay
   *  correct as long as the caller also filters by key length. */
  keyLength?: number;
  /** Return keys only, values null: the SQL selects no value column,
   *  so enumerating ids under a prefix never downloads payloads
   *  (backfill existing-chunk dedupe on a 512 MB host). Backends that
   *  ignore it stay correct; callers must not read values. */
  keysOnly?: boolean;
}

const LIVE_SQL = "(exp IS NULL OR exp > ?)";

/** One page of a list range scan. Exported so tests can pin the
 *  keyLength filter without a live libSQL server. */
export function kvListPageSql(dir: "ASC" | "DESC", keyLength?: number, keysOnly?: boolean): string {
  return `SELECT k, kj, ${keysOnly ? "NULL AS v" : "v"}, ver FROM kono_kv WHERE k >= ? AND k < ? AND ${LIVE_SQL}` +
    (keyLength ? " AND json_array_length(kj) = ?" : "") +
    ` ORDER BY k ${dir} LIMIT ?`;
}

/** Encoded [lo, hi) range for a Deno-KV-style list selector. Supports
 *  prefix, start, and end so callers can page with a cursor and jump
 *  over a subtree (e.g. checkpoint chunk rows below a manifest) instead
 *  of downloading every value under a prefix in one query. */
export function kvListRange(selector: KvListSelector = {}): { lo: string; hi: string } {
  let lo = "";
  let hi = "\uffff";
  if (selector.prefix) {
    const range = keyPrefixRange(selector.prefix);
    lo = range.lo;
    hi = range.hi;
  }
  if (selector.start) {
    const start = encodeKey(selector.start);
    if (start > lo) lo = start;
  }
  if (selector.end) {
    const end = encodeKey(selector.end);
    if (end < hi) hi = end;
  }
  return { lo, hi };
}

const RETRY_DELAYS_MS = [100, 300, 700, 1500];

/** Per-request hard timeout for libSQL HTTP. client.execute had no
 *  abort of its own: a wedged request never threw, so withRetry never
 *  engaged and callers' deadline races merely abandoned it while the
 *  socket (and every progress save behind the same wedged path) hung
 *  — Dec 13 backfill hang. Every request now aborts for real. */
export function kvOpTimeoutMs(): number {
  const v = Number(Deno.env.get("KONO_KV_OP_TIMEOUT_MS"));
  return Number.isFinite(v) && v >= 100 ? Math.floor(v) : 15_000;
}

export function timedKvFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const timeout = AbortSignal.timeout(kvOpTimeoutMs());
  const signal = init?.signal
    ? AbortSignal.any([init.signal, timeout])
    : timeout;
  return fetch(input, { ...init, signal });
}

function isKvTimeoutError(err: unknown): boolean {
  const name = (err as Error)?.name ?? "";
  return name === "TimeoutError" || name === "AbortError";
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      // A timeout already burned the full op budget; retrying it the
      // full ladder multiplies a wedged store into minutes of hang.
      // One retry for a timeout, full ladder for fast failures.
      if (isKvTimeoutError(err) && attempt >= 1) throw err;
      if (attempt < RETRY_DELAYS_MS.length) {
        await new Promise((r) => setTimeout(r, operationalNumber(`KONO_SQL_RETRY${attempt + 1}_MS`)));
      }
    }
  }
  throw lastErr;
}

type KvKey = readonly unknown[];
type EntryLike = { key: KvKey; versionstamp: string | null };
type SetOpts = { expireIn?: number };

const UPSERT =
  `INSERT INTO kono_kv (k, kj, v, ver, exp) VALUES (?, ?, ?, 1, ?)
   ON CONFLICT(k) DO UPDATE SET kj = excluded.kj, v = excluded.v, exp = excluded.exp, ver = kono_kv.ver + 1
   RETURNING ver`;

export async function createTursoKv(url: string, authToken?: string): Promise<Deno.Kv> {
  const client: Client = createClient({
    url,
    ...(authToken ? { authToken } : {}),
    fetch: timedKvFetch,
  });
  const exec = (stmt: InStatement) => withRetry(() => client.execute(stmt));
  await exec(
    "CREATE TABLE IF NOT EXISTS kono_kv (k TEXT PRIMARY KEY, kj TEXT NOT NULL, v TEXT NOT NULL, ver INTEGER NOT NULL, exp INTEGER)",
  );
  // Partial index on expiry: TTL rows (checkpoints, gates) otherwise
  // accumulate forever under lazy expiry and bloat every range scan's
  // row accounting. Purge a bounded batch at startup; reads already
  // treat expired as absent, so this is pure reclamation.
  await exec("CREATE INDEX IF NOT EXISTS kono_kv_exp ON kono_kv (exp) WHERE exp IS NOT NULL").catch(() => {});
  await exec({
    sql: "DELETE FROM kono_kv WHERE k IN (SELECT k FROM kono_kv WHERE exp IS NOT NULL AND exp <= ? LIMIT 1000)",
    args: [Date.now()],
  }).catch(() => {});

  const now = () => Date.now();
  const LIVE = LIVE_SQL;

  const get = async (key: KvKey) => {
    const rs = await exec({
      sql: `SELECT kj, v, ver FROM kono_kv WHERE k = ? AND ${LIVE}`,
      args: [encodeKey(key), now()],
    });
    const row = rs.rows[0];
    if (!row) return { key: [...key], value: null, versionstamp: null };
    return { key: JSON.parse(String(row.kj)) as unknown[], value: JSON.parse(String(row.v)), versionstamp: String(row.ver) };
  };

  const set = async (key: KvKey, value: unknown, opts?: SetOpts) => {
    const exp = opts?.expireIn ? now() + opts.expireIn : null;
    const rs = await exec({
      sql: UPSERT,
      args: [encodeKey(key), JSON.stringify(key), JSON.stringify(value), exp],
    });
    return { ok: true as const, versionstamp: String(rs.rows[0].ver) };
  };

  const del = async (key: KvKey) => {
    await exec({ sql: "DELETE FROM kono_kv WHERE k = ?", args: [encodeKey(key)] });
  };

  const api = {
    get,
    getMany: async (keys: readonly KvKey[]) => {
      const out: Array<{ key: unknown[]; value: unknown; versionstamp: string | null }> = [];
      for (let i = 0; i < keys.length; i += 100) {
        const chunk = keys.slice(i, i + 100);
        const enc = chunk.map(encodeKey);
        const rs = await exec({
          sql: `SELECT k, kj, v, ver FROM kono_kv WHERE k IN (${enc.map(() => "?").join(",")}) AND ${LIVE}`,
          args: [...enc, now()],
        });
        // NOTE: libsql truncates returned TEXT at the first NUL, so the
        // stored encoded key (which contains \0 separators) comes back
        // truncated and can never be used to match rows. Re-encode from
        // the JSON key column (kj, no NULs) instead — that always matches.
        const byEnc = new Map(rs.rows.map((r) => [encodeKey(JSON.parse(String(r.kj)) as unknown[]), r]));
        for (let j = 0; j < chunk.length; j++) {
          const row = byEnc.get(enc[j]);
          out.push(row
            ? { key: JSON.parse(String(row.kj)) as unknown[], value: JSON.parse(String(row.v)), versionstamp: String(row.ver) }
            : { key: [...chunk[j]], value: null, versionstamp: null });
        }
      }
      return out;
    },
    set,
    delete: del,
    list: async function* (
      selector: KvListSelector = {},
      options?: KvListOptions,
    ) {
      const { lo, hi } = kvListRange(selector ?? {});
      const reverse = options?.reverse ?? selector?.reverse;
      const rawLimit = options?.limit ?? selector?.limit;
      const dir = reverse ? "DESC" : "ASC";
      const keyLength = options?.keyLength && options.keyLength > 0
        ? Math.floor(options.keyLength)
        : undefined;
      const limit = rawLimit && rawLimit > 0 ? Math.floor(rawLimit) : -1;
      // Page the SQL range scan: one unbounded query would download
      // every value under the prefix before the first yield (the live
      // backfill hang: all checkpoint chunk payloads in one result).
      const batchSize = Math.max(
        1,
        Math.min(1000, Math.floor(options?.batchSize ?? 100) || 100),
      );
      let cursorLo = lo;
      let cursorHi = hi;
      let remaining = limit;
      while (remaining !== 0) {
        const pageLimit = remaining > 0
          ? Math.min(batchSize, remaining)
          : batchSize;
        const rs = await exec({
          sql: kvListPageSql(dir, keyLength, options?.keysOnly),
          args: [
            cursorLo,
            cursorHi,
            now(),
            ...(keyLength ? [keyLength] : []),
            pageLimit,
          ],
        });
        if (rs.rows.length === 0) break;
        for (const row of rs.rows) {
          yield { key: JSON.parse(String(row.kj)) as unknown[], value: row.v == null ? null : JSON.parse(String(row.v)), versionstamp: String(row.ver) };
        }
        if (remaining > 0) remaining -= rs.rows.length;
        if (rs.rows.length < pageLimit) break;
        // Advance past the last row. The encoded key column can come
        // back truncated at its first NUL, so re-encode from kj. The
        // next cursor is the encoding plus one NUL: greater than the
        // last key itself, still less than every descendant encoding
        // (which extends the parent encoding), so nothing is skipped.
        const lastKey = JSON.parse(String(rs.rows[rs.rows.length - 1].kj)) as unknown[];
        const encoded = encodeKey(lastKey);
        const next = encoded + "\u0000";
        if (reverse) cursorHi = encoded;
        else cursorLo = next;
      }
    },
    atomic: () => {
      const checks: EntryLike[] = [];
      const sets: Array<{ key: KvKey; value: unknown; opts?: SetOpts }> = [];
      const dels: KvKey[] = [];
      const builder = {
        check(entry: EntryLike) { checks.push(entry); return builder; },
        set(key: KvKey, value: unknown, opts?: SetOpts) { sets.push({ key, value, opts }); return builder; },
        delete(key: KvKey) { dels.push(key); return builder; },
        commit: async () => {
          return await withRetry(async () => {
            const tx = await client.transaction("write");
            try {
              // Batched: ONE IN query for all checks (was one round
              // trip per check), ONE tx.batch for all writes (was one
              // per set/delete). A 50-chunk checkpoint publish went
              // from ~51 HTTP round trips to 3 (begin, batch, commit).
              if (checks.length) {
                const enc = checks.map((c) => encodeKey(c.key));
                const rs = await tx.execute({
                  sql: `SELECT kj, ver FROM kono_kv WHERE k IN (${enc.map(() => "?").join(",")}) AND ${LIVE}`,
                  args: [...enc, now()],
                });
                const byEnc = new Map(rs.rows.map((r) => [encodeKey(JSON.parse(String(r.kj)) as unknown[]), String(r.ver)]));
                for (let i = 0; i < checks.length; i++) {
                  const cur = byEnc.get(enc[i]) ?? null;
                  if (cur !== checks[i].versionstamp) { await tx.rollback(); return { ok: false as const }; }
                }
              }
              let stamp = "0";
              const stmts: InStatement[] = [
                ...sets.map((s) => ({
                  sql: UPSERT,
                  args: [encodeKey(s.key), JSON.stringify(s.key), JSON.stringify(s.value),
                    s.opts?.expireIn ? now() + s.opts.expireIn : null],
                })),
                ...dels.map((d) => ({ sql: "DELETE FROM kono_kv WHERE k = ?", args: [encodeKey(d)] })),
              ];
              if (stmts.length) {
                const results = await tx.batch(stmts);
                if (sets.length) stamp = String(results[sets.length - 1].rows[0].ver);
              }
              await tx.commit();
              return { ok: true as const, versionstamp: stamp };
            } catch (err) {
              try { await tx.rollback(); } catch { /* already closed */ }
              throw err;
            } finally {
              tx.close();
            }
          });
        },
      };
      return builder;
    },
    close: () => { client.close(); },
  };
  return api as unknown as Deno.Kv;
}
