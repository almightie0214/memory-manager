---
summary: The McpRecall log's `scores` field is the boosted rankScore (cosine × boostFactor), NOT raw cosine — an offline re-rank that changes boost/minScore must recover cosine = rankScore/boostFactor, and that recovery is usefulness-drift-sensitive.
tags: [recall, replay, eval, ranking, boost]
---

> 출처: R15-T02 (replay eval harness, `src/replay.ts`). 설계: docs/design/R15-recall-replay-eval.md §E2.

`store.logRecall({ scores })` records the **rankScore** (`cosineSimilarity × boostFactor(memory)`,
`src/store.ts` search / `src/index.ts` logRecall), not the raw cosine. R15-E1's label export carries
that same value in `served[].score`. So any offline harness that wants to re-rank the logged pool under
a **different boost or minScore** cannot use `score` directly:

- **Recover cosine first:** `rawCosine = loggedRankScore / boostFactor(memory)`, then re-apply the
  variant boost. Needs the corpus metadata (importance/usefulness/archiveCandidate) that fed
  `boostFactor` — the log alone is insufficient.
- **The identity check is drift-immune, variant scores are not.** At the incumbent (boostWeight 1) the
  recover-then-reapply boost **cancels exactly** (`rawCosine × boostFactor = loggedRankScore`) for ANY
  corpus value, so "incumbent replay reproduces the log" holds even against wrong/drifted corpus
  metadata — it pins the pipeline (sort stability, top-k, minScore no-op), not the corpus. But a real
  variant (boostWeight ≠ 1) multiplies by `boostFactor(memory)` computed from the **current** row, and
  `usefulness` increments on every credited use — so a boost re-weight scored against today's corpus is
  an approximation of the serve-time state. Pin this as a limit; don't silently trust it.

Corollary (why offline miss coverage is null): replay is off-policy over the **logged candidate pool**
(the served ids only). A never-served miss has no logged cosine for that query, so "would-have-served"
is not offline-replayable — surfacing it would need re-embedding the query against the full corpus
(needs Ollama, out of the offline gate). Emit the honest miss **count** with `missCoverage: null`, never
a fabricated number. The graph channel (null-score served items) is a different scale and is excluded
from the cosine/boost re-rank entirely.
