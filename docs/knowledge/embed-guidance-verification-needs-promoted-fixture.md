---
summary: MCP recall on an empty store performs no embedding, so an unavailable-provider UX test must seed a compatible promoted memory to exercise the error path.
---

# Embed activation guidance verification

`MemoryStore.search()` returns an empty result without embedding when no promoted memory is eligible. Therefore an integration test for MCP activation guidance on provider failure must seed one promoted memory whose `embeddingModel`, `embeddingVersion`, dimension, and vector match the configured model. The query then reaches `embedText`, allowing the test to verify that the MCP result is `isError` with activation guidance rather than a raw transport error.
