---
summary: Comparing a derived object's embedding against stored memory embeddings must build the embedding text from the same memorySearchText field shape remember() stores — empty vs filled render lines systematically depress cosine and weaken similarity gates.
tags: [embedding, retrieval, conflict-gate]
---
# Embedding comparison needs matching builder text

> 출처: R4-T05 (설계 `docs/design/R4-memory-pipeline-retrieval.md` §Q5). 결론: 후보 임베딩은 remember()가 저장할 텍스트와 **같은 필드 shape**로 만들어야 cosine 비교가 유효하다.

## TL;DR
Q5 conflict gate embeds a candidate and compares cosine ≥ 0.85 against stored `AgentMemory`
embeddings. Both sides go through `memorySearchText(...)`, but `memorySearchText` renders a fixed
line per field (`Content:`, `Context:`, `Tags:`, `Importance:`, …). If the candidate side is built
from a *partial* field set, those lines render empty while the stored side has them filled — the two
vectors diverge on structure, not meaning, so cosine is depressed and a real contradiction can slip
under the threshold.

## 본문
- Fix: build the `MemoryInput` **once** and use it for both `embedText(memorySearchText(input))`
  and the subsequent `remember(input)`. Same object → same rendered text → a candidate compared
  against the memory it would become scores cosine ≈ 1. (`src/store.ts` `extractFromCheckpoint`.)
- `remember()` normalizes defaults (`content = content ?? summary`, `importance = "medium"`,
  `tags` normalized). Mirror the ones that affect the render (notably `content: summary` and
  `importance: "medium"`) or the lines still differ.
- Test trap: a mock embed server that keys the vector purely off a keyword in the input text
  (e.g. `input.includes("farkey")`) will **pass regardless** of this bug, because text-shape
  differences never change the returned vector. Such a test proves the branch logic, not
  embedding comparability — don't read a green as proof the builder texts match.
- Same rule applies to any future feature that embeds a non-stored object (query rewrites,
  candidate dedup, cross-record similarity): match the stored builder or expect skewed scores.
- A3-T04 added `remember(input, { embedding })` so extractFromCheckpoint can hand its conflict-gate
  vector in instead of re-embedding identical text. That reuse is only sound because the caller passes
  a vector built from `memorySearchText(memoryInput)` where `memoryInput` renders **identically** to the
  `normalized` object remember() would build (tags already `["candidate","validated"]` in normalized
  order, `content = summary`, `importance = "medium"`). A future caller whose input diverges from
  remember()'s normalization (e.g. unsorted tags, missing `content`) would store an embedding that no
  longer matches its own `memorySearchText`, silently skewing every later cosine gate against it — so
  build the vector from the exact normalized-input shape, or let remember() embed it.
