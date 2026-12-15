# Knowledge sources — researched Dec 2026

Goal: tools that increase KONO's knowledge on topics, keyless first (the
router runs free-tier; a required key is a dead tool), with optional free
keys only where they buy reliability.

## Implemented (`toolbox/knowledge.ts`)

- `research_topic` — parallel structured sources, RRF-fused, DOI/title
  de-duplicated, failed/empty sources named in the result.
  - scholarly: OpenAlex (keyless; free `KONO_OPENALEX_KEY` = 10x budget,
    `KONO_CONTACT_EMAIL` = polite pool), Crossref (keyless, mailto polite
    pool), arXiv Atom API (keyless), Semantic Scholar (keyless shared pool
    429s often — best-effort; free `KONO_SEMANTIC_SCHOLAR_KEY` = dedicated
    1 req/s).
  - entity: Wikidata `wbsearchentities` (keyless, CC0), Wikipedia search.
  - packages: npm registry search, crates.io search (both keyless).
  - qa: StackExchange API (keyless quota), Hacker News Algolia (keyless).
  - books: OpenLibrary search (keyless).
- `learn_topic` — research + read top pages + index into RAG docs with
  provenance (topic/title/url/source/learned_at), so knowledge persists
  and is retrieved in later turns instead of re-searched. Empty documents
  are never indexed.

## Considered, not integrated

- Brave Search / Tavily / Exa / Perplexity APIs — better web search, but
  key-required and metered; existing keyless `web_search` (DDG/Wikipedia/
  Mojeek RRF) covers the slot. Revisit if a key is supplied.
- WolframAlpha — key-required.
- Context7 / library-docs MCPs — key/account-gated; npm/crates metadata
  plus web_fetch of docs covers most of it keyless.
- Europe PMC / PubMed E-utilities — keyless and strong for biomedical;
  add as a `biomedical` group if medical topics become common.
- GitHub code/repo search — unauthenticated rate limits are tight and a
  GitHub integration already exists in the workspace UI.
- DBpedia SPARQL — Wikidata covers entity facts with cleaner licensing.
