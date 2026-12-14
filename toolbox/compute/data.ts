/** computeTools: data tool specification. */
import type { ToolboxApi } from "../index.ts";
import type { ToolSpec, Json } from "../types.ts";
import { query as jsonQuery } from "../jsonpath.ts";
import { csvToObjects, flatten as flattenObj, getPath, isObj, objectsToCsv, toCsv } from "../util.ts";

export function dataTool(api: ToolboxApi): ToolSpec {
  return {
      name: "data", parallelizable: true,
      kind: "data",
      aliases: ["json", "json_query", "json_transform", "csv", "query_data"],
      deterministic: true,
      description:
        "Work with structured data: JSONPath-lite queries (`$.items[?(@.price>10)].name`, `..id`), JSON⇄CSV/TSV/NDJSON conversion, reshaping (pick/omit/flatten/compact/sort/unique/group/rename) and JSON Schema validation. One tool for every data-shape problem.",
      parameters: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["query", "convert", "transform", "validate"], default: "query" },
          data: { description: "Object, array, or a string when `from` says how to parse it." },
          path: { type: "string", default: "$", description: "JSONPath-lite expression for op=query." },
          from: { type: "string", enum: ["json", "csv", "tsv", "ndjson"], description: "Parse `data` as this format first." },
          to: { type: "string", enum: ["json", "csv", "tsv", "ndjson", "keys"], description: "Output format for op=convert." },
          pick: { type: "array", items: { type: "string" } },
          omit: { type: "array", items: { type: "string" } },
          rename: { type: "object", description: "Map old key → new key." },
          flatten: { type: "boolean", default: false },
          compact: { type: "boolean", default: false },
          sort_by: { type: "string" },
          sort_desc: { type: "boolean", default: false },
          unique_by: { type: "string" },
          group_by: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 10_000 },
          schema: { type: "object", description: "JSON Schema for op=validate." },
          coerce: { type: "boolean", default: true },
        },
        required: ["op"],
        additionalProperties: false,
      },
      run: (args) => {
        const parse = (): unknown => {
          const raw = args.data;
          if (typeof raw !== "string") return raw;
          const from = String(args.from ?? "json");
          if (from === "csv" || from === "tsv") return csvToObjects(raw, from === "tsv" ? "\t" : ",");
          if (from === "ndjson") return raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
          return JSON.parse(raw);
        };
        const input = parse();
        const op = String(args.op ?? "query");

        if (op === "query") {
          const hits = jsonQuery(input, String(args.path ?? "$"));
          return {
            op, path: String(args.path ?? "$"), count: hits.length,
            value: hits.length === 1 ? hits[0] : hits,
            ...(hits.length > 200 ? { truncated: true, note: "showing all matches; narrow the path for less" } : {}),
          };
        }
        if (op === "convert") {
          const to = String(args.to ?? "json");
          if (to === "json") return { op, to, value: input };
          const rows = Array.isArray(input) ? input : [input];
          if (to === "keys") {
            const keys = new Set<string>();
            for (const r of rows) if (isObj(r)) for (const k of Object.keys(r)) keys.add(k);
            return { op, to, keys: [...keys], count: keys.size };
          }
          if (to === "ndjson") return { op, to, value: rows.map((r) => JSON.stringify(r)).join("\n"), lines: rows.length };
          const delim = to === "tsv" ? "\t" : ",";
          const text = rows.every((r) => isObj(r)) ? objectsToCsv(rows as Json[], delim) : toCsv(rows as unknown[][], delim);
          return { op, to, rows: rows.length, value: text };
        }
        if (op === "transform") {
          const applyOne = (row: unknown): unknown => {
            if (Array.isArray(row)) return row.map(applyOne);
            if (!isObj(row)) return row;
            let out: Json = row;
            if (Array.isArray(args.pick)) {
              const picked: Json = {};
              for (const path of args.pick) { const v = getPath(out, String(path)); if (v !== undefined) picked[String(path)] = v as Json["x"]; }
              out = picked;
            }
            if (Array.isArray(args.omit)) {
              const trimmed: Json = {};
              for (const [k, v] of Object.entries(out)) if (!args.omit.map(String).includes(k)) trimmed[k] = v;
              out = trimmed;
            }
            if (isObj(args.rename)) {
              const renamed: Json = {};
              for (const [k, v] of Object.entries(out)) renamed[(args.rename as Json)[k] as string ?? k] = v;
              out = renamed;
            }
            if (args.flatten === true) out = flattenObj(out);
            if (args.compact === true) {
              const kept: Json = {};
              for (const [k, v] of Object.entries(out)) {
                if (v === null || v === "" || v === undefined) continue;
                if (Array.isArray(v) && v.length === 0) continue;
                if (isObj(v) && Object.keys(v).length === 0) continue;
                kept[k] = v;
              }
              out = kept;
            }
            return out;
          };
          let value: unknown = applyOne(input);
          let rows = Array.isArray(value) ? value : null;
          if (rows && typeof args.sort_by === "string") {
            const desc = args.sort_desc === true;
            const key = args.sort_by;
            rows = [...rows].sort((a, b) => {
              const x = getPath(a, key), y = getPath(b, key);
              const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""));
              return desc ? -cmp : cmp;
            });
          }
          if (rows && typeof args.unique_by === "string") {
            const seen = new Set<string>();
            rows = rows.filter((r) => {
              const key = JSON.stringify(getPath(r, args.unique_by as string));
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
          }
          if (rows && args.limit !== undefined) rows = rows.slice(0, Number(args.limit));
          if (rows && typeof args.group_by === "string") {
            const grouped: Json = {};
            for (const r of rows) {
              const key = String(getPath(r, args.group_by) ?? "null");
              (grouped[key] ??= [] as never[]);
              (grouped[key] as unknown[]).push(r);
            }
            return { op, grouped_by: args.group_by, groups: Object.keys(grouped).length, value: grouped };
          }
          value = rows ?? value;
          return { op, value, rows: rows?.length ?? null };
        }
        if (op === "validate") {
          if (args.schema === undefined) throw new Error("schema is required for validate");
          const result = api.validateJson(input, args.schema, { coerce: args.coerce !== false });
          return {
            op, valid: result.ok, coerced: result.repaired ?? false, repairs: result.repairs ?? 0,
            issues: result.issues.filter((i) => i.severity === "error").slice(0, 20).map((i) => ({ path: i.path, keyword: i.keyword, message: i.message })),
            ...(result.ok ? { value: result.value } : {}),
          };
        }
        throw new Error(`unknown op "${op}"`);
      },
    };
}
