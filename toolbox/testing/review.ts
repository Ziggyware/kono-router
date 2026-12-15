// Section-by-section sign-off review: before a file may be called complete,
// the agent must walk it section by section and ask of each part, "is this
// as good as I can make it?" — improving what is improvable instead of
// rubber-stamping a file that merely works. Pure extraction + message; the
// build gate records the reviewed workspace signature so unchanged content
// is reviewed once, and any edit re-opens review of the new content.

export interface FileSection { name: string; line: number }

const MAX_SECTIONS = 24;
const DECL = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let|var|def|struct|impl|trait|fn|func)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*$/;
const LANDMARK = /<(head|body|header|nav|main|section|article|aside|footer|form|table|dialog|template|style|script)\b[^>]*(?:id|class|aria-label)\s*=\s*"([^"]+)"|<(head|body|header|nav|main|footer|style|script)\b/gi;

/** Named sections of one file, in order, with 1-based start lines. */
export function fileSections(path: string, content: string): FileSection[] {
  const lines = content.split("\n");
  const out: FileSection[] = [];
  const md = /\.(md|markdown|mdx)$/i.test(path);
  const html = /\.(html?|xhtml)$/i.test(path);
  for (let i = 0; i < lines.length && out.length < MAX_SECTIONS; i++) {
    const line = lines[i];
    if (md) {
      const m = line.match(HEADING);
      if (m) out.push({ name: `${"#".repeat(m[1].length)} ${m[2].slice(0, 60)}`, line: i + 1 });
      continue;
    }
    if (html) {
      for (const m of line.matchAll(LANDMARK)) {
        if (out.length >= MAX_SECTIONS) break;
        out.push({ name: `<${(m[1] ?? m[3]).toLowerCase()}${m[2] ? ` ${m[2].slice(0, 40)}` : ""}>`, line: i + 1 });
      }
      continue;
    }
    const m = line.match(DECL);
    if (m) out.push({ name: `${m[1]} ${m[2]}`, line: i + 1 });
  }
  if (!out.length) {
    // No named structure: review in line-range chunks so nothing is skipped.
    const chunk = 60;
    for (let start = 0; start < lines.length && out.length < MAX_SECTIONS; start += chunk) {
      out.push({ name: `lines ${start + 1}–${Math.min(lines.length, start + chunk)}`, line: start + 1 });
    }
  }
  return out;
}

export interface ReviewFile { path: string; sections: FileSection[]; totalLines: number }

/** The send-back instruction enumerating every section to interrogate. */
export function sectionReviewMessage(files: ReviewFile[], warningLines: string[] = []): string {
  const total = files.reduce((n, f) => n + f.sections.length, 0);
  return [
    `[section review] Clean and tested is not complete. Before any file below may be called complete, go over it section by section (${files.length} file(s), ${total} section(s)) and ask of each section: "Is this as good as I can make this part?"`,
    ...files.flatMap((f) => [
      `${f.path} (${f.totalLines} lines):`,
      ...f.sections.map((s) => `  - ${f.path}:${s.line} ${s.name}`),
    ]),
    ...(warningLines.length ? ["", "Warnings to fold into the review:", ...warningLines] : []),
    "For every section, honestly judge: correctness and edge cases, clarity and naming, duplication, error/empty/loading handling, performance and memory, security, and — for UI — accessibility, responsiveness, and Dec 2026 look and feel. If a section can be made better within the user's request, make it better now (fs_patch), then re-run app_debug/app_test; do not churn sections that are already as good as you can make them, and do not expand scope the user did not ask for.",
    "Record the verdict per file in the task notes (what you improved, or why each section already passes). Only when every section passes that question may you call the file complete and answer. Editing a file re-opens review of its new content.",
  ].join("\n");
}
