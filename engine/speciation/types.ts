/** Tool speciation (variants, gauntlet, operators, selection, evolution cycle) — see engine/speciation/*.ts. */

import type { Json } from "../../types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProbeCase {
  args: Json;
  expect: {
    ok: boolean;
    result_includes?: string;
    result_path?: string;
    max_ms?: number;
  };
}

export type VariantOperator = "original" | "rewrite" | "param" | "compose" | "specialize" | "harden" | "manual";
export type VariantStatus = "shadow" | "canary" | "champion" | "retired";

export interface ToolVariantDef {
  name: string;
  variant_id: string;
  parent_id: string | null;
  generation: number;
  operator: VariantOperator;
  origin: "human" | "model" | "evolution";
  status: VariantStatus;
  description: string;
  parameters: Json;
  code: string;
  kind: string;
  deterministic?: boolean;
  admin?: boolean;
  timeout_ms?: number;
  probes: ProbeCase[];
  gauntlet_note?: string;
  created_at: number;
  updated_at: number;
}

export interface ToolLineage {
  name: string;
  champion: string;
  variants: string[];
  pinned: boolean;
  disabled?: boolean;
  /** Arg-key pattern counts (keys only, never values) — fuel for the
   *  specialize operator; sampled in the dispatch wrapper. */
  arg_patterns?: Record<string, number>;
  updated_at: number;
}

export interface EvolutionReport {
  at: number;
  targets: string[];
  actions: string[];
  mutations: number;
}
