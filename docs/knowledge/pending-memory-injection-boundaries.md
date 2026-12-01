---
summary: Non-promoted memory records (candidate/validated) must be filtered at every injection path, including graph expansion, not only semantic search.
tags: [memory-pipeline, injection]
---
# Pending Memory Injection Boundaries

> Source: R2-T06. Conclusion: candidate reviewability and context injection are separate paths.

## TL;DR
When adding memory states, filter every non-promoted record (`candidate`/`validated`) from every context-producing path. `search` is not enough if graph expansion later reads the full registry.

## Notes
`begin_turn` combines semantic search results with graph-related memories. A non-promoted record that shares tags or relations with a promoted seed can leak through graph expansion even when semantic search itself returns only `promoted` memories.

Keep review surfaces explicit, such as `list_candidates`, and keep injection paths limited to `promoted` records by default.
