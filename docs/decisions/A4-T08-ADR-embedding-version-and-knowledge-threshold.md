# embeddingVersion는 `model#text-shape`이고 recall 제외 게이트는 version으로 판정한다; knowledge corpus는 별도 threshold를 쓴다

> 출처: A4-T08 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A4). 상태: accepted.

## Context

`memorySearchText`의 고정 스캐폴드(모든 memory에 `Kind:/Title:/…/Importance:` 라인을 값 유무와
무관하게 방출)가 memory 간 구조를 거의 동일하게 만들어 cosine 바닥을 올렸다. 그 결과 0.85 conflict
게이트의 오탐이 늘고 query-vs-memory 점수가 눌려 `minScore`가 0.25까지 내려가야 했다. 스캐폴드를
제거하면 기존에 저장된 embedding은 **새 텍스트 shape와 비교 불가**가 된다 — cosine이 의미가 아니라
구조 차이로 왜곡되므로, 옛 벡터가 랭킹/conflict에 섞이면 안 된다.

또한 union serving은 raw summary인 knowledge corpus와 (이제 더 얇아진) templated memory corpus를
**하나의 `minScore`**로 판정해 knowledge 쪽으로 기울었다.

## Decision

1. **`memorySearchText`는 값이 있는 의미 필드만 방출한다** — `Title`(항상), 그리고 비어있지 않을
   때만 `Summary/Content/Context/Lesson/Action/Tags`. `Kind/Project/Harness/Evidence`와
   `Importance`(boostFactor가 이미 랭크 시 반영 — 이중 계산)는 embedding 텍스트에서 제외한다.
   비교의 **양쪽이 같은 이 함수 하나**를 지나므로 candidate와 stored 텍스트 shape는 계속 일치한다
   (`docs/knowledge/embedding-comparison-needs-matching-builder-text.md` 계약).

2. **`embeddingVersion`는 `${embedModel}#<text-shape>` 형식이다** (`embeddingVersionFor`,
   `src/store.ts`). 현재 shape 태그는 `text-v2`. **recall 제외를 결정하는 비교는 모두
   `embeddingModel`이 아니라 `embeddingVersion`으로 한다** — search 필터, conflict/dedup 게이트
   (`conflictingMemories`·`duplicateMemories`·`canValidateCandidate`·`markContradictedMemories`),
   그리고 관측 카운트(`promotedEmbeddingMismatchCount`·`stats().embeddingMismatch`). version이
   model을 포함하므로 model swap과 text-shape bump이 **하나의 제외 조건**으로 합쳐진다.

   > **계약(미래 태스크가 따른다):** `memorySearchText`의 **필드 배치를 바꾸면
   > `EMBED_TEXT_SHAPE`(현재 `"text-v2"`)를 반드시 bump한다.** bump하지 않으면 옛 shape 벡터가
   > 새 벡터와 섞여 cosine을 왜곡한다. **재임베드 마이그레이션은 비목표다** — 옛 행은 랭킹에서
   > 조용히 빠지고(그 수는 `embeddingMismatch`로 가시화됨), `normalizeStoredMemory`는 legacy
   > fallback(`embeddingVersion ?? embeddingModel ?? "unknown"`)을 유지해 pre-bump 행이 bare
   > model 문자열로 정규화돼 version 필터에서 자연 제외되게 한다.

3. **knowledge corpus는 `config.knowledgeMinScore`(env `SELF_IMPROVE_KNOWLEDGE_MIN_SCORE`,
   기본 0.5 > `minScore` 0.25)를 쓴다.** memory search는 계속 `config.minScore`를 쓴다.
   두 threshold는 `serveRecall`에서 분리 배선된다(`ServeRecallOptions.knowledgeMinScore`는
   knowledge 랭킹에만 흐르고, memory 필터는 `searchMemories` 내부의 `config.minScore`가 소유).

## Consequences

- **강제:** memorySearchText 필드 shape를 바꾸는 미래 태스크는 `EMBED_TEXT_SHAPE`를 bump해야 한다.
  bump 시점에 기존 promoted 행 전부가 recall에서 빠지며(재임베드 전까지) `stats().embeddingMismatch`가
  그 수를 보고한다 — "빈 스토어처럼 보이는 조용한 recall 소멸"을 막는 신호다.
- **허용:** knowledge/memory threshold를 독립적으로 튜닝. 관련 env 인벤토리는 A5 설치 태스크가 흡수.
- **비목표:** 옛 embedding 재계산. 필요해지면 별도 백필 태스크로 분리한다.
- 관련: `docs/knowledge/embedding-comparison-needs-matching-builder-text.md`(빌더 대칭),
  `docs/knowledge/recall-exclusion-report-must-track-the-exclusion-filter.md`(카운트 정합).
