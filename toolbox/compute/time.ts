/** Compute toolbox (time, crypto, data transforms) — see toolbox/compute/*.ts. */

// --- time helpers -----------------------------------------------------------

const UNIT_MS: Record<string, number> = {
  ms: 1,
  msec: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
  mo: 2_592_000_000,
  month: 2_592_000_000,
  months: 2_592_000_000,
  y: 31_536_000_000,
  yr: 31_536_000_000,
  year: 31_536_000_000,
  years: 31_536_000_000,
};

export function parseDuration(input: string): number | null {
  const src = input.trim().toLowerCase();
  if (!src) return null;
  const sign = src.startsWith("-") ? -1 : 1;
  const body = /^[+-]/.test(src) ? src.slice(1).trimStart() : src;
  if (!body) return null;
  if (/^p/i.test(body)) {
    const m = body.match(
      /^p(?:(\d+(?:\.\d+)?)y)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)d)?(?:t(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?)?$/,
    );
    if (!m || !m.slice(1).some((x) => x !== undefined)) return null;
    const [y, mo, d, h, mi, s] = m.slice(1).map((x) => (x ? Number(x) : 0));
    return sign *
      (y * UNIT_MS.y + mo * UNIT_MS.mo + d * UNIT_MS.d + h * UNIT_MS.h +
        mi * UNIT_MS.m + s * UNIT_MS.s);
  }
  const re = /(\d+(?:\.\d+)?)\s*([a-z]+)/g;
  let total = 0;
  let found = false;
  let consumed = 0;
  for (const m of body.matchAll(re)) {
    const at = m.index ?? 0;
    if (body.slice(consumed, at).trim()) return null;
    const unit = UNIT_MS[m[2]];
    if (unit === undefined) return null;
    total += Number(m[1]) * unit;
    consumed = at + m[0].length;
    found = true;
  }
  if (!found && /^\d+(?:\.\d+)?$/.test(body)) return sign * Number(body);
  if (!found || body.slice(consumed).trim()) return null;
  return sign * total;
}

export function humanize(ms: number): string {
  const abs = Math.abs(ms);
  const sign = ms < 0 ? "-" : "";
  if (abs < 1000) return `${sign}${Math.round(abs)}ms`;
  const units: Array<[string, number]> = [["d", UNIT_MS.d], ["h", UNIT_MS.h], [
    "m",
    UNIT_MS.m,
  ], ["s", 1000]];
  let rest = Math.round(abs);
  const out: string[] = [];
  for (const [label, size] of units) {
    const n = Math.floor(rest / size);
    if (n > 0) {
      out.push(`${n}${label}`);
      rest -= n * size;
    }
    if (out.length === 2) break;
  }
  return sign + out.join(" ");
}

export function parseInstant(value: unknown, zone?: string): number | null {
  if (typeof value === "number") return guessEpoch(value);
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  if (/^now$/i.test(raw)) return Date.now();
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return guessEpoch(Number(raw));
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) return parsed;
  const ago = raw.match(/^(.+?)\s+ago$/i);
  if (ago) {
    const duration = parseDuration(ago[1]);
    if (duration !== null) return Date.now() - Math.abs(duration);
  }
  const duration = parseDuration(raw);
  if (duration !== null) return Date.now() + duration;
  void zone;
  return null;
}

export function guessEpoch(n: number): number {
  const abs = Math.abs(n);
  if (abs < 1e11) return Math.round(n * 1000);
  if (abs < 1e14) return Math.round(n);
  if (abs < 1e17) return Math.round(n / 1000);
  return Math.round(n / 1e6);
}

export function zoneInfo(
  date: Date,
  zone: string,
): { local: string; offset_minutes: number; zone: string } {
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = Object.fromEntries(
      fmt.formatToParts(date).map((p) => [p.type, p.value]),
    );
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
    );
    return {
      local: `${parts.year}-${parts.month}-${parts.day}T${
        String(Number(parts.hour) % 24).padStart(2, "0")
      }:${parts.minute}:${parts.second}`,
      offset_minutes: Math.round((asUtc - date.getTime()) / 60_000),
      zone,
    };
  } catch {
    throw new Error(`invalid IANA time zone "${zone}"`);
  }
}

export const offsetLabel = (min: number): string => {
  const sign = min < 0 ? "-" : "+";
  const abs = Math.abs(min);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${
    String(abs % 60).padStart(2, "0")
  }`;
};
