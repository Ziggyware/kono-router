/** computeTools: time tool specification. */
import type { ToolSpec } from "../types.ts";
import { humanize, offsetLabel, parseDuration, parseInstant, zoneInfo } from "./time.ts";

export function timeTool(): ToolSpec {
  return {
      name: "time", parallelizable: true,
      kind: "time",
      aliases: ["datetime", "clock", "date", "duration", "timezone"],
      deterministic: true,
      description:
        "Time arithmetic you can trust: current instant in any IANA zone, parse ISO/epoch/relative expressions, add or subtract durations (\"2h30m\", \"P1DT2H\"), diff two instants, and convert with correct UTC offsets. Never guess a date or a timezone again.",
      parameters: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["now", "parse", "add", "diff", "convert"], default: "now" },
          value: { description: "ISO string, epoch number, \"now\", or a duration for add." },
          other: { description: "Second instant for diff." },
          duration: { type: "string", description: "e.g. \"90m\", \"2 days\", \"P1DT2H\"." },
          zone: { type: "string", default: "UTC", description: "IANA zone, e.g. America/New_York." },
          unit: { type: "string", enum: ["ms", "s", "m", "h", "d"], default: "ms", description: "Unit for diff output." },
        },
        required: ["op"],
        additionalProperties: false,
      },
      run: (args) => {
        const op = String(args.op ?? "now");
        const zone = String(args.zone ?? "UTC");
        const describe = (ms: number) => {
          const date = new Date(ms);
          const info = zoneInfo(date, zone);
          return {
            iso: date.toISOString(),
            local: info.local,
            zone: info.zone,
            utc_offset: offsetLabel(info.offset_minutes),
            epoch_ms: ms,
            epoch_s: Math.floor(ms / 1000),
            weekday: new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long" }).format(date),
          };
        };
        if (op === "now") return { op, ...describe(Date.now()) };
        if (op === "parse") {
          const ms = parseInstant(args.value ?? "now", zone);
          if (ms === null) throw new Error(`cannot parse instant: ${String(args.value).slice(0, 80)}`);
          return { op, ...describe(ms) };
        }
        if (op === "add") {
          const base = parseInstant(args.value ?? "now", zone);
          if (base === null) throw new Error("cannot parse `value`");
          const duration = parseDuration(String(args.duration ?? ""));
          if (duration === null) throw new Error("cannot parse `duration` (try \"90m\", \"2 days\", \"P1DT2H\")");
          return { op, from: describe(base), delta: humanize(duration), ...describe(base + duration) };
        }
        if (op === "diff") {
          const a = parseInstant(args.value ?? "now", zone);
          const b = parseInstant(args.other ?? "now", zone);
          if (a === null || b === null) throw new Error("cannot parse one of the instants");
          const ms = b - a;
          const unit = String(args.unit ?? "ms");
          const factor = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit] ?? 1;
          return { op, from: describe(a), to: describe(b), unit, value: Number((ms / factor).toFixed(3)), ms, human: humanize(ms), days: Number((ms / 86_400_000).toFixed(3)) };
        }
        if (op === "convert") {
          const ms = parseInstant(args.value ?? "now", zone);
          if (ms === null) throw new Error("cannot parse `value`");
          return { op, ...describe(ms) };
        }
        throw new Error(`unknown op "${op}"`);
      },
    };
}
