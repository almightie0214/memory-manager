---
status: adopted
milestone: R15-E3
date: 2026-07-07
lever: usefulness-boost
supersedes: none
---

# R15-E3 — usefulness boost proposal round (2026-07-07)

Offline replay eval (R15-E2) over usefulness-boost variants. **Propose-only**: adoption and
deployment of any winning variant is a **separate follow-up milestone** after this human gate —
this round never edits config and never touches the serving/hook path.
See `docs/design/R15-recall-replay-eval.md` §E3.

## Round inputs

- Boost sweep (boostWeight): 1, 0, 0.5, 1.5, 2 (incumbent = 1)
- Held at incumbent: topK=5, minScore=0.25, embeddingSource=body
- Undated calls (excluded from both segments): 0
- Corpus-miss served ids (absent from snapshot → boost 1 assumed): 0
- Identity check (incumbent replay reproduces the log): **PASS**

## Recommendation — INSUFFICIENT SAMPLE

No segment cleared the sample gate (labeled calls carrying ≥1 non-vetoed classified echo, per
segment). This is a valid, honest round output — the boost variants are **not** scored on noise.
Accumulate more labeled recall calls (echoed hits/misses) and re-run this round. The identity
check passed, so the replay model itself is sound; only the sample is thin.

## Sample gate

| segment | calls | effectiveSample | sufficient |
| --- | --- | --- | --- |
| pre-M129 | 15 | 0 | no |
| post-M129 | 1 | 0 | no |

## Pinned limits

- Would-have-served miss coverage is NOT offline-replayable (a never-served miss has no logged cosine); missCoverage is null, only the miss count is honest.
- Boost re-weight (boostWeight != 1) uses CURRENT corpus metadata; usefulness/importance drift since serve time is an approximation (identity at boostWeight 1 is drift-immune — the boost cancels).
- Embedding-source is method-level (needs re-embedding) → judgment-only, not replayed here.
- Personal memories are hit-only (no miss channel); only kn: docs carry hit+miss.
- top-k beyond the logged pool is not replayable (candidates past the incumbent's served slice were never logged); a larger top-k is capped at the logged pool size.
- The graph channel (null-score served items) is a different scale and is excluded from the cosine/boost re-rank.

