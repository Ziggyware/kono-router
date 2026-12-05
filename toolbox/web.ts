/** Web toolbox (SSRF-safe fetch, readable extraction, keyless search) — see toolbox/web/*.ts. */

// Public barrel for toolbox/web.ts — split along functional seams. Import surface is unchanged.
export { httpFetch } from "./web/fetch.ts";
export type { Fetched } from "./web/fetch.ts";
export { extractPage, toMarkdown } from "./web/extract.ts";
export type { Page } from "./web/extract.ts";
export { search } from "./web/search.ts";
export type { Hit } from "./web/search.ts";
export { isPrivateProbe, webTools } from "./web/tools.ts";
