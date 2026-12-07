export interface IntentGraph {
  taskType: string;
  language: string | null;
  framework: string | null;
  requirements: string[];
  constraints: string[];
  affectedLayers: string[];
  performanceCritical: boolean;
  concurrencyCritical: boolean;
  securityCritical: boolean;
}

export function buildIntentGraph(prompt: string): IntentGraph {
  const lower = prompt.toLowerCase();
  return {
    taskType: lower.includes('refactor') ? 'refactor' : 'implementation',
    language: lower.includes('typescript') ? 'typescript' : null,
    framework: lower.includes('hono') ? 'hono' : null,
    requirements: prompt.split('\n').map(x => x.trim()).filter(Boolean),
    constraints: [],
    affectedLayers: [],
    performanceCritical: lower.includes('performance'),
    concurrencyCritical: lower.includes('concurrent'),
    securityCritical: lower.includes('security'),
  };
}
