/** computeTools: text tool specification. */
import type { Json, ToolSpec } from "../types.ts";
import { lineDiff } from "../files.ts";
import {
  dice,
  getPath,
  isObj,
  ratio as levRatio,
  tokenize,
  truncate,
} from "../util.ts";
import {
  coerceTextValue,
  cosineI8,
  dequantize,
  embed,
  quantize,
  summarize as extractiveSummary,
} from "../vec.ts";

export function textTool(): ToolSpec {
  return {
    name: "text", parallelizable: true,
    kind: "text",
    aliases: [
      "text_tools",
      "regex",
      "extract_text",
      "diff",
      "similarity",
      "summarize",
    ],
    deterministic: true,
    description:
      "Text surgery: regex extraction (or built-in emails/urls/numbers/dates), line or word diffs, similarity scoring (Levenshtein, trigram Dice, token Jaccard, embedding cosine), regex replace, template interpolation, extractive summarisation and corpus stats. Covers the long tail of string work in one schema.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [
            "extract",
            "similarity",
            "diff",
            "replace",
            "template",
            "summarize",
            "stats",
          ],
          default: "extract",
        },
        text: { type: "string" },
        other: { type: "string", description: "Second text for diff." },
        candidates: {
          type: "array",
          items: { type: "string" },
          description: "Compare `text` against each of these.",
        },
        pattern: {
          type: "string",
          description: "Regex (JS syntax) for extract/replace.",
        },
        flags: { type: "string", default: "gi" },
        kind: {
          type: "string",
          enum: [
            "emails",
            "urls",
            "numbers",
            "dates",
            "uuids",
            "ips",
            "hashtags",
            "mentions",
          ],
          description: "Preset extractor when `pattern` is absent.",
        },
        replacement: { type: "string", default: "" },
        vars: {
          type: "object",
          description: "Template variables, dot-paths allowed.",
        },
        max_chars: {
          type: "integer",
          minimum: 80,
          maximum: 20_000,
          default: 600,
        },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
        algorithm: {
          type: "string",
          enum: ["combined", "levenshtein", "trigram", "token", "embedding"],
          default: "combined",
        },
      },
      required: ["op"],
      additionalProperties: false,
    },
    run: (args) => {
      const op = String(args.op ?? "extract");
      const text = coerceTextValue(args.text ?? args.input ?? args.content ?? "");
      if (!text && op !== "stats") throw new Error("text is empty");
      const limit = Math.max(1, Math.min(500, Number(args.limit ?? 50)));

      if (op === "extract") {
        const presets: Record<string, string> = {
          emails: "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}",
          urls: "https?://[^\\s<>\"')]+",
          numbers: "-?\\d+(?:\\.\\d+)?",
          dates: "\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b",
          uuids:
            "\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b",
          ips: "\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b",
          hashtags: "#[A-Za-z0-9_]+",
          mentions: "@[A-Za-z0-9_]+",
        };
        const pattern = typeof args.pattern === "string" && args.pattern
          ? args.pattern
          : presets[String(args.kind ?? "urls")];
        if (!pattern) throw new Error("provide `pattern` or a known `kind`");
        const flags = String(args.flags ?? "gi").replace(/[^gimsuy]/g, "");
        const re = new RegExp(
          pattern,
          flags.includes("g") ? flags : `${flags}g`,
        );
        const matches: Json[] = [];
        for (const m of text.matchAll(re)) {
          if (matches.length >= limit) break;
          matches.push({
            value: m[0].slice(0, 500),
            index: m.index,
            ...(m.length > 1
              ? {
                groups: m.slice(1, 6).map((g) =>
                  truncate(String(g ?? ""), 200)
                ),
              }
              : {}),
            ...(m.groups ? { named: m.groups } : {}),
          });
        }
        return { op, pattern, count: matches.length, matches };
      }

      if (op === "similarity") {
        const candidates = Array.isArray(args.candidates)
          ? (args.candidates as unknown[]).map(String).slice(0, 100)
          : [];
        if (candidates.length === 0) throw new Error("candidates is required");
        const algorithm = String(args.algorithm ?? "combined");
        const tokens = new Set(tokenize(text));
        const queryVector = algorithm === "embedding"
          ? dequantize(quantize(embed(text)))
          : null;
        const scored = candidates.map((c) => {
          const other = new Set(tokenize(c));
          let inter = 0;
          for (const t of tokens) if (other.has(t)) inter++;
          const jaccard = tokens.size && other.size
            ? inter / (tokens.size + other.size - inter)
            : 0;
          const lev = levRatio(text.toLowerCase(), c.toLowerCase());
          const tri = dice(text, c);
          const embeddingCosine = queryVector
            ? cosineI8(queryVector, dequantize(quantize(embed(c))))
            : undefined;
          const score = algorithm === "levenshtein"
            ? lev
            : algorithm === "trigram"
            ? tri
            : algorithm === "token"
            ? jaccard
            : algorithm === "embedding"
            ? Math.max(0, embeddingCosine ?? 0)
            : 0.45 * tri + 0.3 * jaccard + 0.25 * lev;
          return {
            candidate: c,
            score: Number(score.toFixed(4)),
            trigram: Number(tri.toFixed(4)),
            token_jaccard: Number(jaccard.toFixed(4)),
            levenshtein: Number(lev.toFixed(4)),
            ...(embeddingCosine === undefined
              ? {}
              : { embedding_cosine: Number(embeddingCosine.toFixed(4)) }),
          };
        }).sort((a, b) => b.score - a.score);
        return {
          op,
          algorithm,
          count: scored.length,
          best: scored[0],
          ranked: scored,
        };
      }

      if (op === "diff") {
        const other = coerceTextValue(args.other ?? "");
        const before = text.split("\n");
        const after = other.split("\n");
        const diff = lineDiff(before, after);
        const added = diff.split("\n").filter((l) => l.startsWith("+")).length;
        const removed = diff.split("\n").filter((l) =>
          l.startsWith("-")
        ).length;
        return {
          op,
          added,
          removed,
          identical: before.join("\n") === after.join("\n"),
          diff: truncate(diff, 20_000),
        };
      }

      if (op === "replace") {
        const pattern = String(args.pattern ?? "");
        if (!pattern) throw new Error("pattern is required");
        const flags =
          String(args.flags ?? "gi").replace(/[^gimsuy]/g, "").includes("g")
            ? String(args.flags ?? "gi").replace(/[^gimsuy]/g, "")
            : `${String(args.flags ?? "gi").replace(/[^gimsuy]/g, "")}g`;
        const re = new RegExp(pattern, flags);
        const replacement = String(args.replacement ?? "");
        let count = 0;
        const out = text.replace(re, (...m: unknown[]) => {
          count++;
          return replacement.replace(
            /\$(\d+)/g,
            (_s, i: string) => String(m[Number(i)] ?? ""),
          );
        });
        return {
          op,
          replacements: count,
          chars: out.length,
          text: truncate(out, 40_000),
        };
      }

      if (op === "template") {
        const vars = isObj(args.vars) ? args.vars : {};
        const missing: string[] = [];
        const out = text.replace(
          /\{\{\s*([\w.$-]+)\s*\}\}/g,
          (_m, path: string) => {
            const value = getPath(vars, path);
            if (value === undefined) {
              missing.push(path);
              return "";
            }
            return typeof value === "object"
              ? JSON.stringify(value)
              : String(value);
          },
        );
        return {
          op,
          chars: out.length,
          missing: [...new Set(missing)].slice(0, 20),
          text: out,
        };
      }

      if (op === "summarize") {
        const maxChars = Math.max(
          80,
          Math.min(20_000, Number(args.max_chars ?? 600)),
        );
        const summary = extractiveSummary(text, maxChars);
        return {
          op,
          original_chars: text.length,
          summary_chars: summary.length,
          compression: Number(
            (summary.length / Math.max(1, text.length)).toFixed(3),
          ),
          summary,
        };
      }

      // stats
      const words = text.match(/[\p{L}\p{N}'-]+/gu) ?? [];
      const sentences = text.split(/[.!?]+\s/).filter((s) =>
        s.trim().length > 0
      );
      const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim()).length;
      const freq = new Map<string, number>();
      for (const w of words.map((w) => w.toLowerCase())) {
        if (w.length > 3) freq.set(w, (freq.get(w) ?? 0) + 1);
      }
      const top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)
        .map(([word, count]) => ({ word, count }));
      return {
        op: "stats",
        chars: text.length,
        words: words.length,
        unique_words: freq.size,
        sentences: sentences.length,
        paragraphs,
        avg_word_length: Number(
          (words.reduce((n, w) => n + w.length, 0) / Math.max(1, words.length))
            .toFixed(2),
        ),
        avg_sentence_words: Number(
          (words.length / Math.max(1, sentences.length)).toFixed(1),
        ),
        reading_time_seconds: Math.round((words.length / 230) * 60),
        estimated_tokens: Math.ceil(text.length / 4),
        top_words: top,
      };
    },
  };
}
