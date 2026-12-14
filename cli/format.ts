/** Terminal formatting for the kono CLI: stream rows, tables, stats. */
/** His stream-row format, exact:
 *  "${first_8} ... ${latest_24}    ${relative_path}${name}:(${total})"
 *  name = filename (path shown) for file requests, else one descriptor
 *  word and no relative_path. */
export function formatStreamRow(row: {
  head?: string; tail?: string; chars?: number; descriptor?: string; filePath?: string;
}): string {
  let relativePath = "", name = String(row.descriptor || "chat").trim().split(/\s+/)[0] || "chat";
  if (row.filePath) {
    const target = row.filePath.replace(/\\/g, "/");
    const slash = target.lastIndexOf("/");
    relativePath = slash >= 0 ? target.slice(0, slash + 1) : "";
    name = slash >= 0 ? target.slice(slash + 1) : target;
  }
  const clean = (s: string) => s.replace(/[\r\n\t]+/g, " ");
  return `${clean(row.head ?? "")} ... ${clean(row.tail ?? "")}    ${relativePath}${name}:(${row.chars ?? 0})`;
}

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}
export const fmtMs = (ms: number) => ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
export const trunc = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) => cells.map((c, i) => (c ?? "").padEnd(widths[i])).join("  ").trimEnd();
  return [line(headers), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

