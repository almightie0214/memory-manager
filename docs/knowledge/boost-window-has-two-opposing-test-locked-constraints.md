---
summary: boostFactor's window is pinned by TWO opposing tests — verify.mjs Q1 requires importance to overtake a ~5%-more-relevant peer (high boost must exceed 1/0.95≈1.053) while verify-offline A4-T04 requires the max/min ratio to stay well under 1.6 so a ~1.6x relevance gap can't invert; naively clamping to 0.95..1.15 breaks Q1, so narrow the RATIO (usefulness cap + critical) and keep high=1.1.
tags: [ranking, search, boost, testing, regression-invariant]
---
# boostFactor is locked by two opposing test cases — narrow the ratio, not the whole window

> 출처: A4-T04 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A4). search/boost 랭킹 정합 스윕.

## TL;DR

`boostFactor` (src/store.ts) 의 곱셈 창을 좁힐 때 **두 방향의 제약이 서로 다른 테스트로 고정**돼
있다. 하나만 보고 값을 바꾸면 다른 쪽이 조용히 깨진다.

- **하한(관련 집합 내 재정렬은 유지):** `scripts/verify.mjs` Q1 테스트("search filters by minScore
  then ranks by score × boost")가 cosine 0.95 + `high` importance 메모리가 cosine 1.0 + `medium`
  메모리를 **추월**하도록 단언한다(`hi` first). 이게 성립하려면 `boost(high)/boost(medium) >
  1.0/0.95 ≈ 1.053` — 즉 `high` boost가 최소 ~1.053을 넘어야 한다. 그래서 `high: 1.1`을 유지했다.
  이건 버그가 아니라 **의도된 동작**(boost가 relevant set 안에서 importance/usefulness로 재정렬).
- **상한(1.6배 격차 역전 금지):** `scripts/verify-offline.mjs` A4-T04 테스트가 cosine 0.65 `low`
  메모리가 cosine 0.42 `critical`+useful 메모리를 **이기도록** 단언한다. 옛 창(0.9..1.44, ratio
  1.6)은 이 ~1.6x 격차를 뒤집었다. 막으려면 `max_boost/min_boost` 비율을 1.6보다 확실히 낮춰야
  한다.

## 함정

"곱셈 범위를 0.95..1.15로 조여라"를 **글자 그대로** `low..critical`을 0.95..1.15로 만들면 `high`가
1.05 근처가 돼 Q1의 5% 추월(하한)이 깨진다. 정답은 **개별 값의 절대 범위가 아니라 max/min 비율을
줄이는 것**이다. 실제 채택값: `low 0.97 / medium 1.0 / high 1.1 / critical 1.15`, `usefulness =
min(1 + u*0.01, 1.05)`, `archive 0.5`. → 비-archive 창 ~0.97..1.208, ratio ~1.25 (< 1.6는 확보,
high 1.1 > 1.053은 유지). 좁힘의 대부분은 usefulness cap(1.2→1.05)과 critical(1.2→1.15)에서 나오지
`high`가 아니다.

## 교훈

boost/랭킹 가중치를 만질 때는 **두 게이트(verify.mjs Q1 + verify-offline A4-T04)를 같이** 돌려라.
하나만 green이면 다른 불변을 깬 것이다. 관련: [[embedding-comparison-needs-matching-builder-text]]
(cosine 비교 전제).
