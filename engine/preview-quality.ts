export interface PreviewQualityReport {
  accessibility: number;
  responsiveness: number;
  maintainability: number;
  findings: string[];
}

export function evaluatePreview(html: string): PreviewQualityReport {
  const findings: string[] = [];

  if (!html.includes('viewport')) findings.push('missing viewport meta');
  if (!html.includes('aria-')) findings.push('missing aria attributes');

  return {
    accessibility: findings.length ? 0.6 : 1,
    responsiveness: html.includes('@media') ? 1 : 0.5,
    maintainability: 0.75,
    findings,
  };
}
