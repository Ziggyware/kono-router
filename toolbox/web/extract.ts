import { decodeEntities, oneLine, stripTags } from "../util.ts";

// --- readable extraction ----------------------------------------------------

export const attr = (tag: string, name: string): string | undefined => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "") : undefined;
};

const absolutize = (href: string, base: string): string => {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
};

function mainRegion(html: string): string {
  const body = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
  for (const tag of ["article", "main"]) {
    const m = body.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
    if (m && stripTags(m[1]).length > 500) return m[1];
  }
  return body;
}

/** HTML → Markdown. Deliberately lossy: structure and prose survive, chrome dies. */
export function toMarkdown(html: string, base = ""): string {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|noscript|template|svg|canvas|iframe|video|audio|object|map)\b[\s\S]*?<\/\1>/gi, " ");
  s = s.replace(/<(nav|footer|aside|form|button|select|dialog)\b[\s\S]*?<\/\1>/gi, " ");

  const blocks: string[] = [];
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const code = decodeEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""));
    blocks.push("```\n" + code.replace(/\n{3,}/g, "\n\n").trim() + "\n```");
    return `\n\n\u0001${blocks.length - 1}\u0001\n\n`;
  });
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, t: string) => `\`${stripTags(t)}\``);
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = attr(tag, "src");
    return src ? `![${attr(tag, "alt") ?? ""}](${absolutize(src, base)})` : "";
  });
  s = s.replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (tag, inner: string) => {
    const label = stripTags(inner);
    if (!label) return "";
    const href = attr(tag, "href");
    if (!href || /^(javascript:|#|mailto:)/i.test(href)) return label;
    return `[${label}](${absolutize(href, base)})`;
  });
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, t: string) => `\n\n${"#".repeat(Number(lvl))} ${stripTags(t)}\n\n`);
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, t: string) => `**${stripTags(t)}**`);
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, t: string) => `_${stripTags(t)}_`);
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, t: string) => `\n- ${stripTags(t)}`);
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, t: string) => `\n\n> ${stripTags(t)}\n\n`);
  s = s.replace(/<\/(td|th)>/gi, " | ");
  s = s.replace(/<\/(tr|table)>/gi, "\n");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|section|header|article|main|h[1-6]|ul|ol|dl|figure|figcaption)>/gi, "\n\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  s = s.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).join("\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  s = s.replace(/\u0001(\d+)\u0001/g, (_m, i: string) => blocks[Number(i)] ?? "");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

export interface Page {
  title: string;
  description: string;
  canonical: string;
  published: string;
  markdown: string;
  text: string;
  headings: string[];
  links: Array<{ text: string; url: string }>;
}

export function extractPage(html: string, base: string): Page {
  const title = stripTags(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "") ||
    stripTags(html.match(/<meta\b[^>]*property=["']og:title["'][^>]*>/i)?.[0] ?? "");
  const meta = (name: string): string => {
    const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
    for (const tag of tags) {
      const key = (attr(tag, "name") ?? attr(tag, "property") ?? "").toLowerCase();
      if (key === name) return attr(tag, "content") ?? "";
    }
    return "";
  };
  const markdown = toMarkdown(mainRegion(html), base);
  const headings = [...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1]).slice(0, 60);
  const links: Array<{ text: string; url: string }> = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = attr(`<a ${m[1]}>`, "href");
    if (!href || /^(javascript:|#)/i.test(href)) continue;
    const url = absolutize(href, base);
    if (seen.has(url) || !/^https?:/i.test(url)) continue;
    seen.add(url);
    const text = stripTags(m[2]).slice(0, 140);
    if (text) links.push({ text, url });
    if (links.length >= 150) break;
  }
  return {
    title: oneLine(title, 200),
    description: oneLine(meta("description") || meta("og:description"), 400),
    canonical: meta("og:url") || (html.match(/<link\b[^>]*rel=["']canonical["'][^>]*>/i)?.[0] ? attr(html.match(/<link\b[^>]*rel=["']canonical["'][^>]*>/i)![0], "href") ?? "" : "") || base,
    published: meta("article:published_time") || meta("datePublished"),
    markdown,
    text: markdown.replace(/[#>*_`]|\(([^)]+)\)|\[|\]/g, "").replace(/\n{2,}/g, "\n\n").trim(),
    headings,
    links,
  };
}
