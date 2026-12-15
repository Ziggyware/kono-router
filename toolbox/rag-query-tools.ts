// Agent-facing embeddings query/audit tools (read-only assortment).
// Cleanup stays an admin-page action; agents can inspect and report.
import { ragAdminAudit, ragAdminQuery } from "./rag-admin-query.ts";
import type { Json, ToolSpec } from "./types.ts";

const MODES = [
  "text", "regex", "descriptor", "path", "project", "model", "kind",
  "facet", "invalid", "duplicates", "stale-model", "largest", "newest",
  "oldest", "by-doc", "group", "similar", "neighbors",
];

export const ragQueryTools: ToolSpec[] = [
  {
    name: "embeddings_query",
    parallelizable: true,
    kind: "rag",
    aliases: ["rag_admin_query", "embedding_query", "index_query"],
    description:
      "Query stored embeddings many ways beyond semantic search: text, regex, descriptor, path, project/solution, model, kind, facet, invalid rows, duplicates, stale-model rows, largest/newest/oldest, by-doc, neighbors of a chunk, similar-to a chunk (cosine), and group-by views (collection/model/kind/facet/project/solution/dims/doc). Every result carries solution+project+path+filename+descriptor context.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: MODES, default: "text" },
        q: { type: "string", description: "Query text, regex, value, doc path, or chunk id (similar/neighbors)." },
        collection: { type: "string", description: "Omit for all collections." },
        group_by: {
          type: "string",
          enum: ["collection", "model", "kind", "facet", "project", "solution", "dims", "doc"],
        },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) =>
      await ragAdminQuery(ctx, {
        mode: String(args.mode ?? "text"),
        q: typeof args.q === "string" ? args.q : undefined,
        collection: typeof args.collection === "string"
          ? args.collection
          : undefined,
        group_by: typeof args.group_by === "string" ? args.group_by : undefined,
        limit: Number(args.limit ?? 50),
      }) as unknown as Json,
  },
  {
    name: "embeddings_audit",
    parallelizable: true,
    kind: "rag",
    aliases: ["rag_audit", "index_audit", "invalid_embeddings"],
    description:
      "Audit every embedding row and index for validity: empty text, missing/malformed vectors, dims mismatch, unembedded rows, wrong namespace/kind, duplicate content, empty or all-invalid custom indexes, damaged registry rows. Read-only; removal is the admin cleanup action on the Embeddings page.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run: async (_args, ctx) => await ragAdminAudit(ctx) as unknown as Json,
  },
];
