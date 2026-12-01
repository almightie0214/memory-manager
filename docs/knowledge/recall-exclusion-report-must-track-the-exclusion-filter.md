---
summary: When you tighten what the recall search filter excludes (e.g. embeddingModel → embeddingVersion), the mismatch-count report (promotedEmbeddingMismatchCount, stats.embeddingMismatch) must switch to the SAME predicate, or a change that empties recall shows 0 mismatches and looks like an empty store.
tags: [embedding, observability, recall]
---
# Recall 제외 카운트는 실제 제외 필터와 같은 술어를 써야 한다

> 출처: A4-T08 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A4). 결론: search가 무엇을
> 떨구는지 보고하는 카운트는 search의 실제 제외 조건과 **같은 필드**로 판정해야 관측이 정합한다.

## 본문

- `promotedEmbeddingMismatchCount`와 `stats().embeddingMismatch`의 존재 이유(A4-T04)는
  "recall이 조용히 떨군 promoted 행 수를 가시화해, model 교체로 recall이 비면 *빈 스토어*가 아니라
  *제외됨*으로 보이게" 하는 것이다.
- A4-T08이 search 제외 필터를 `embeddingModel === config.embedModel`에서
  `embeddingVersion === embeddingVersionFor(config.embedModel)`로 좁혔다. 이때 카운트를
  `embeddingModel` 비교로 **남겨두면** 함정이 생긴다: text-shape bump(model 불변) 후 legacy 행은
  model이 여전히 일치 → 카운트 0을 보고하지만, version은 불일치 → search는 전부 제외한다.
  결과적으로 recall이 비었는데 계기판은 "mismatch 0"이라 원인이 안 보인다.
- 그래서 A4-T08은 두 카운트도 version 비교로 함께 전환했다. 설계서는 명시적으로 "제외 비교 두
  곳(search·conflict)"만 지목했지만, 카운트를 그대로 두면 "user-visible error reporting 약화 금지"
  불변을 깨므로 카운트 전환은 재서술이 아니라 정합성 수리다.
- **일반화:** recall/serving에서 "무엇을 떨궜나"를 보고하는 진단 카운트는 항상 실제 drop 조건을
  거울처럼 따라야 한다. drop 조건을 바꿀 때 리포트 술어를 같이 바꾸지 않으면, 그 리포트는 새로
  생긴 drop 클래스에 대해 조용히 거짓말을 한다.
- 검증: `scripts/verify-offline.mjs`의 "search ranking coherence" 스텝이 (a) 다른 model의 행과
  (b) legacy pre-bump shape 행 두 경우 모두 `embeddingMismatch === 1` + search 제외를 단언한다.
