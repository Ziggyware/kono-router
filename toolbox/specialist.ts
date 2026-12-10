import type { Json, ToolSpec } from "./types.ts";

/**
 * Ask a specialist AI a question. The specialist is described by free text and
 * the request is executed as an internal streamed completion, then returned as
 * text.
 */
export const specialistTools: ToolSpec[] = [
  {
    name: "ask_specialist",
    kind: "task",
    aliases: ["specialist_ai", "ask_expert", "consult_specialist", "specialist"],
    timeoutMs: 180_000,
    description:
      "Ask a specialist AI a focused question. Use this when a task benefits from a domain specialist (for example: security reviewer, SQL optimizer, regex expert, API designer, accessibility auditor, performance engineer). " +
      "The tool streams the specialist's response internally and returns the full text response. " +
      "Provide a clear specialist description and a concrete prompt.",
    parameters: {
      type: "object",
      properties: {
        specialist: {
          type: "string",
          description: "Specific specialist description (e.g. \"PostgreSQL query performance expert\", \"frontend accessibility auditor\", \"threat-modeling security engineer\").",
        },
        prompt: {
          type: "string",
          description: "The question or task to ask the specialist.",
        },
        model: {
          type: "string",
          description: "Optional model/lane override (e.g. free:smart, free:code, free:reasoning).",
        },
        max_tokens: {
          type: "integer",
          minimum: 64,
          maximum: 8192,
          description: "Optional maximum response tokens.",
        },
      },
      required: ["specialist", "prompt"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const specialist = String(args.specialist ?? "").trim();
      const prompt = String(args.prompt ?? "").trim();
      if (!specialist) throw new Error("specialist is required");
      if (!prompt) throw new Error("prompt is required");

      const ask = ctx.caps?.specialist;
      if (!ask) throw new Error("specialist consultations are unavailable in this context");

      ctx.event?.("ask_specialist.start", { specialist: specialist.slice(0, 120), prompt_chars: prompt.length });

      const result = await ask(
        {
          specialist,
          prompt,
          ...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
          ...(Number.isFinite(Number(args.max_tokens)) ? { maxTokens: Number(args.max_tokens) } : {}),
        },
        ctx.signal,
      );

      ctx.event?.("ask_specialist.end", { ok: result.ok, ms: result.ms, model: result.model ?? "", response_chars: result.response.length });

      if (!result.ok) {
        return {
          ok: false,
          specialist: result.specialist,
          prompt: result.prompt,
          model: result.model,
          ms: result.ms,
          error: result.error || "specialist consultation failed",
          response: result.response || "",
        } as Json;
      }

      return {
        ok: true,
        specialist: result.specialist,
        prompt: result.prompt,
        model: result.model,
        ms: result.ms,
        response: result.response,
      } as Json;
    },
  },
];
