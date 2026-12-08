export interface PixelReport {
  status: "sampled" | "unavailable";
  source: "display-capture" | "uploaded-image";
  sig: string;
  page: string;
  at: number;
  width?: number;
  height?: number;
  samples?: Array<{ name: string; x: number; y: number; rgba: number[]; hex: string }>;
  note: string;
}
export function parsePixels(input: unknown): PixelReport | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid pixel report");
  const r = input as Record<string, unknown>;
  if ((r.status !== "sampled" && r.status !== "unavailable") || (r.source !== "display-capture" && r.source !== "uploaded-image") || typeof r.sig !== "string" || !r.sig || r.sig.length > 64 || typeof r.page !== "string" || !r.page || r.page.length > 300 || !Number.isSafeInteger(r.at) || Number(r.at) < 0 || typeof r.note !== "string" || r.note.length > 600) throw new Error("invalid pixel metadata");
  const report: PixelReport = { status: r.status, source: r.source, sig: r.sig, page: r.page, at: Number(r.at), note: r.note };
  if (report.status === "unavailable") return report;
  const w = Number(r.width), h = Number(r.height);
  if (!Number.isSafeInteger(r.width) || !Number.isSafeInteger(r.height) || w < 1 || h < 1 || w > 8192 || h > 8192 || w * h > 16777216 || !Array.isArray(r.samples) || r.samples.length < 1 || r.samples.length > 45) throw new Error("invalid pixel dimensions/sample count");
  report.width = w; report.height = h;
  report.samples = r.samples.map((raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid pixel sample");
    const s = raw as Record<string, unknown>;
    if (typeof s.name !== "string" || !s.name || s.name.length > 60 || !Number.isInteger(s.x) || !Number.isInteger(s.y) || Number(s.x) < 0 || Number(s.y) < 0 || Number(s.x) >= w || Number(s.y) >= h || !Array.isArray(s.rgba) || s.rgba.length !== 4 || s.rgba.some((n: unknown) => typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 255)) throw new Error("invalid pixel coordinate/color");
    const rgba = s.rgba as number[];
    return { name: s.name, x: Number(s.x), y: Number(s.y), rgba, hex: "#" + rgba.slice(0, 3).map((n) => n.toString(16).padStart(2, "0")).join("") };
  });
  return report;
}
export function pixelView(report: PixelReport | undefined, sig: string, page?: string, now = Date.now()) {
  if (!report) return { status: "unavailable", note: "No captured pixels. Use Capture preview pixels (permission required) or upload a preview screenshot in Runtime debug. CSS colors are not screen pixels." };
  const stale = report.sig !== sig || (page !== undefined && report.page !== page) || now - report.at > 30000 || report.at > now + 5000;
  return { ...report, status: report.status === "unavailable" ? "unavailable" : stale ? "stale" : report.source === "uploaded-image" ? "reported-image" : "current", sampled_at: report.at, age_s: Math.max(0, Math.round((now - report.at) / 1000)), reported_by: "browser", provenance: report.source === "uploaded-image" ? "User-supplied image: capture time and correspondence to the preview are unverified" : "Browser-reported same-tab capture; not independently attested by server" };
}
