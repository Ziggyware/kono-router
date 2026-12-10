/** Live defaults and lowerable ceilings for declared tool duration arguments. */
import type { ToolSpec } from "../toolbox/types.ts";
import { operationalNumber, registerOperational } from "./operational-settings.ts";
interface ParameterRule { path: string[]; field: 'default' | 'maximum'; name: string }
const controls = new Map<string, ParameterRule[]>();
export function registerToolParameters(tool: ToolSpec) {
  if (tool.dynamic || controls.has(tool.name)) return;
  const entries: ParameterRule[] = [];
  function visit(value: unknown, path: string[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const schema = value as Record<string, unknown>;
    const param = path.at(-1) ?? '';
    if (/^(?:timeout_ms|wait_ms|max_ms|cache_ms|cache_seconds|ttl_seconds|ttl_ms|interval_ms|delay_ms|settle_ms)$/.test(param)) {
      const min = typeof schema.minimum === 'number' ? schema.minimum : 0;
      const max = typeof schema.maximum === 'number' ? schema.maximum : 900_000;
      for (const field of ['default', 'maximum'] as const) {
        const fallback = schema[field];
        if (typeof fallback !== 'number' || !Number.isSafeInteger(fallback)) continue;
        const name = `KONO_TOOL_${tool.name}_${path.filter((x) => x !== 'properties').join('_')}_${field}`.toUpperCase();
        registerOperational({ name, label: `${tool.name} · ${param} ${field === 'maximum' ? 'ceiling' : 'default'}`, group: `Tool · ${tool.name}`,
          description: `${field === 'maximum' ? 'Lowerable per-call ceiling; cannot exceed the shipped safety maximum. Explicit arguments above this are refused.' : 'Value filled when the caller omits this argument; explicit valid arguments override it.'} ${typeof schema.description === 'string' ? schema.description : 'Duration for this tool operation.'} The enclosing tool deadline and chat deadline can end work earlier. Keep default at or below its ceiling.`,
          default: fallback, min, max, unit: param.endsWith('seconds') ? 'seconds' : 'ms',
          dependsOn: [ `KONO_TOOL_${tool.name.toUpperCase()}_TIMEOUT_MS`, ...(['default','maximum'] as const).filter((x) => x !== field && typeof schema[x] === 'number').map((x) => name.replace(new RegExp(`${field.toUpperCase()}$`), x.toUpperCase())) ] });
        entries.push({path,field,name});
      }
    }
    for (const [key, child] of Object.entries(schema)) visit(child, [...path,key]);
  }
  visit(tool.parameters, []); controls.set(tool.name, entries);
}
export function effectiveToolParameters(tool: ToolSpec): Record<string, unknown> {
  const entries = controls.get(tool.name);
  if (!entries?.length) return tool.parameters;
  const result = structuredClone(tool.parameters);
  for (const entry of entries) {
    let at = result;
    for (const key of entry.path) at = at[key] as Record<string, unknown>;
    at[entry.field] = operationalNumber(entry.name);
  }
  // Deployment variables may have been edited outside the transactional API.
  // Never project an impossible default above a lowered argument ceiling.
  for (const entry of entries.filter((e) => e.field === 'default')) {
    let at = result; for (const key of entry.path) at = at[key] as Record<string, unknown>;
    if (typeof at.maximum === 'number' && typeof at.default === 'number') at.default = Math.min(at.default, at.maximum);
  }
  return result;
}
