# Opt-in hybrid retrieval behind the MemoryStore facade

> Source: store modularization and Hybrid RAG request. Status: accepted.

## Context

The existing recall contract filters promoted memories by embedding identity,
scope and raw cosine before evidence-based boosting. Callers consume raw cosine
in `SearchResult.score`; persistence and concurrency contracts must survive the
module split.

## Decision

`MemoryStore` continues to own paths, mutable drain state, locks and durable I/O.
Operation modules borrow typed subsets of `StoreContext` with the same store as
their receiver. The facade retains public and private method dispatch, including
fault-injection seams. No module instantiates another store or moves a lock
across an asynchronous boundary.

Dense ranking remains the default, including its existing tie ordering. Opt-in
hybrid modes apply BM25 and equal-weight RRF only after the original eligibility
gates. MMR selects from a bounded fused pool, maximizing normalized fused relevance
minus maximum nonnegative cosine to previously selected memories. Its pool is
raised to at least the requested limit. Hybrid ties use code-unit ID ordering.

`score` and `rankScore` retain their cosine and boosted-cosine meanings. Optional
telemetry reports lexical, fusion and step-local MMR values; hybrid result order
need not be monotone in `rankScore`. No ranking state is persisted. The existing
[no-time-decay decision](A7-T07-ADR-no-time-decay.md) remains binding.

## Consequences

Lexical hits below `minScore` cannot be rescued, by design. MMR can trade relevance
ordering for context diversity; it is separately opt-in. Repo-knowledge and graph
expansion are outside this change. BM25 statistics are computed from the eligible
snapshot, avoiding cache invalidation and persistence changes.

`npm run eval:retrieval` exercises the actual facade with curated text, fixed
synthetic vectors, graded judgments and duplicate clusters. Per-mode thresholds
are a frozen initial baseline, not evidence of production embedding quality.
Real-corpus evaluation is needed before changing the default retrieval mode.
