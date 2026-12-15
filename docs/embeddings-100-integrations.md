# 100 ways to integrate embeddings into KONO

Status: **implemented** = shipped in code (existing RAG/embed tools or `embeddings_insights`); **planned** = documented opportunity, not claimed shipped.

## Implemented now: `embeddings_insights`

Modes: `classify` (intent/task/provider routing), `cluster`, `dedupe`, `outliers`, `drift`, `coverage`, `rank`, `diverse` (MMR packing). Pure vector math in `toolbox/embed-integrations.ts`, unit-tested, bounded inputs, empty texts skipped, model/dims reported, no raw vectors by default.

## The 100

1. Semantic code search — implemented
2. Chat history recall — planned
3. Tool-result recall — planned
4. Duplicate code detection — implemented
5. Near-duplicate doc detection — implemented
6. Semantic file clustering — implemented
7. Outlier file detection — implemented
8. Intent routing — implemented
9. Task classification — implemented
10. Provider/model routing by prompt type — planned
11. Cache key semantic matching — planned
12. Prompt dedupe — implemented
13. Context compression selection — planned
14. MMR diverse context packing — implemented
15. Coverage-gap analysis vs requirements — implemented
16. Drift detection between versions — implemented
17. Regression semantic diff — implemented
18. Test selection by changed code — planned
19. Flaky-test clustering — planned
20. Error-message clustering — planned
21. Log anomaly detection — planned
22. Incident similarity — implemented
23. Support-ticket triage — implemented
24. Bug-report dedupe — implemented
25. Feature-request clustering — planned
26. Documentation gap finder — planned
27. Stale-doc detection vs code — planned
28. API misuse examples retrieval — planned
29. Similar function finder — planned
30. Refactor candidate grouping — planned
31. Dead-code candidate similarity — planned
32. Naming consistency audit — planned
33. Comment/code mismatch — planned
34. TODO prioritization — planned
35. Security pattern similarity — planned
36. Secret-like text clustering (redacted) — planned
37. Dependency purpose matching — planned
38. GitHub class matching — planned
39. Stdlib member recommendation — planned
40. Import suggestion — planned
41. Type similarity search — planned
42. Schema field matching — planned
43. Data migration mapping — planned
44. Log template mining — planned
45. Metric name normalization — planned
46. Alert correlation — planned
47. User feedback themes — planned
48. Conversation topic segmentation — planned
49. Long-chat summarization chunk selection — planned
50. Question answering over workspace — planned
51. Citation grounding — planned
52. Hallucination claim matching to sources — planned
53. Requirement traceability — planned
54. Acceptance-criteria coverage — planned
55. Task assignment by expertise — planned
56. Agent specialization routing — planned
57. Subagent result dedupe — planned
58. Plan step dedupe — planned
59. Tool selection recommendation — planned
60. Tool argument example retrieval — implemented
61. Workflow template matching — implemented
62. Prompt template recommendation — implemented
63. Few-shot example selection — implemented
64. Eval case selection — implemented
65. Eval failure clustering — implemented
66. Benchmark contamination check — planned
67. Dataset dedupe — planned
68. Dataset balance audit — planned
69. Label consistency check — planned
70. Active-learning sample selection — planned
71. Synthetic data diversity — planned
72. Translation memory — planned
73. Terminology consistency — planned
74. Accessibility issue clustering — planned
75. UI component similarity — planned
76. Design token matching — planned
77. Audio transcript search — planned
78. Video chapter search — planned
79. Email triage — planned
80. Calendar event matching — planned
81. Contact dedupe — planned
82. Product recommendation — planned
83. Search query expansion — planned
84. Autocomplete semantic suggestions — planned
85. Spell/typo tolerant search — planned
86. Multilingual search — planned
87. Cross-repo search — planned
88. Monorepo ownership inference — planned
89. Code review reviewer suggestion — planned
90. PR description generation context — planned
91. Changelog grouping — planned
92. Release-note dedupe — planned
93. Migration guide retrieval — planned
94. Onboarding path personalization — planned
95. Learning-resource recommendation — planned
96. Knowledge-graph edge suggestion — planned
97. Entity resolution — planned
98. Anomaly in embedding index health — implemented
99. Model drift monitoring — implemented
100. Embedding quality A/B evaluation — implemented

## Production notes

- Never index empty documents; respect .gitignore; carry solution+project+path+filename+descriptor context.

- Dedupe canonically by content hash + model; indexes reference shared chunks.

- Calibrate thresholds per embedder (hash-384 cosines differ from MiniLM); report model with every score.

- Bound batch sizes, pace remote calls, gate on memory governor, fall back remote → local neural → hash.

- Evaluate retrieval (recall@k, MMR diversity, drift) before trusting a new integration.

## Best ways embeddings increase intelligence (priority order)

1. **Right context, not more context** — hybrid BM25+dense retrieval with MMR diverse packing puts the few relevant, non-redundant chunks in front of the model; this is the largest quality lever.
2. **Memory that compounds** — indexing chat, tool results, traces, code, and docs (with solution/project/path/descriptor context) lets each run start from prior verified work instead of rediscovering it.
3. **Routing** — classify intent/task and route to the right model, tool subset, specialist agent, and few-shot examples before spending tokens.
4. **Coverage & gap detection** — embed requirements/acceptance criteria and measure best-match coverage against code/tests; uncovered requirements are found before sign-off, not after.
5. **Dedupe & canonical store** — content-hash + model canonical chunks referenced by every index; removes duplicate context, cuts cost, and makes updates propagate once.
6. **Drift & staleness** — compare centroids across versions/time to detect docs drifting from code, behavior drifting from spec, and index/model drift.
7. **Failure intelligence** — cluster errors, eval failures, flaky tests, and incidents so fixes address families, not singletons.
8. **Outlier/anomaly surfacing** — files, logs, or rows semantically unlike their peers are where bugs, PII, and misconfigurations hide.
9. **Example selection** — retrieve nearest verified examples (tool calls, fixes, eval cases) as few-shot grounding instead of generic prompts.
10. **Self-evaluation** — recall@k, coverage, diversity, and drift metrics on the embedding system itself, so intelligence gains are measured, not assumed.

## Additional implemented uses 101-121: `embeddings_uses`

Researched modern patterns (semantic caching, kNN classification, novelty/anomaly, routing/clustering beyond search) implemented as pure vector math in `toolbox/embed-uses.ts`, unit-tested in `tests/embed_uses_test.ts`:

101. Analogy arithmetic (a-b+c) — implemented
102. Medoid extractive summary — implemented
103. Topic segmentation of ordered text — implemented
104. Change-point detection in a sequence — implemented
105. kNN similarity-weighted vote classification — implemented
106. Contradiction candidate pairs — implemented
107. Paraphrase-band pairs (similar, not duplicate) — implemented
108. Bridge items between clusters — implemented
109. Hub detection in neighbor graph — implemented
110. Isolation score (sparse-region items) — implemented
111. Density map — implemented
112. Cohesion distribution stats — implemented
113. Query expansion candidates — implemented
114. Multi-aspect ranking (min + mean) — implemented
115. Aspect set-cover selection — implemented
116. Char-budget relevance packing — implemented
117. Cluster representatives (medoid per cluster) — implemented
118. Label-consistency audit / mislabel suspects — implemented
119. Novelty vs known set — implemented
120. Similarity-threshold calibration from pair-score gap — implemented
121. Semantic cache match (reuse answer on near-identical query) — implemented

## Code editing/generation uses: `embeddings_code_uses`

122. Clone candidates — implemented
123. Refactor groups — implemented
124. Test selection by changed code — implemented
125. Bug localization from error text — implemented
126. Comment/code mismatch — implemented
127. Dead-code candidates (no counterpart) — implemented
128. Stale-doc candidates — implemented
129. Documentation gaps — implemented
130. Schema/migration field mapping with margin — implemented
131. Rename suggestion to canonical names — implemented
132. Import suggestion — implemented
133. Type matching — implemented
134. Security-pattern matching — implemented
135. Reviewer suggestion by expertise — implemented
136. Ownership inference — implemented
137. Completion-context budget packing — implemented
138. Naming outliers — implemented
139. TODO prioritization vs goal — implemented
