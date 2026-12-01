---
summary: compactStore strips embeddings from deprecated/superseded memory rows because recall never returns them (promoted-only sidecar) AND those states are transition-terminal — adding any downward→promoted reactivation path would silently recall embedding-less (unrankable) rows unless the strip is undone.
tags: [memory-pipeline, drain, compaction, recall, retention]
---
# deprecated/superseded 임베딩 strip은 "non-recall + terminal" 전제에 결합돼 있다

> 출처: A4-T03 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A4). 결론: drain phase (c)의
> `compactStore`가 무한 성장하는 memories.jsonl을 bound하려고 `deprecated`/`superseded` 행의
> ~9KB 임베딩을 in-place로 비운다(`embedding: []`, `embeddingDim: 0`). 이건 두 불변에 **암묵적으로**
> 의존한다.

## TL;DR

임베딩을 지워도 안전한 이유는 두 가지가 동시에 참이기 때문이다:

1. **recall이 이 행을 절대 안 읽는다.** `search`는 promoted-only sidecar(`listPromoted`, A4-T01)만
   읽고, correction 스캔(`relatedMemoryIndexes`)은 `downwardStates`를 필터한다. deprecated/superseded는
   어느 recall 경로에도 안 뜬다.
2. **이 상태는 transition-terminal이다.** `allowedTransitions[deprecated] === []`,
   `[superseded] === []` — promoted로 돌아갈 경로가 없다. 그래서 지운 임베딩이 다시 필요해지지 않는다.

## 함정 (미래 태스크가 밟을 곳)

둘 중 하나라도 깨지면 strip이 **조용한 데이터 손실**이 된다:

- **downward→promoted "재활성화" transition을 추가하면** — 재활성화된 행은 임베딩이 비어 있어
  `search`의 `embeddingModel/embeddingDim` 필터에 걸려 **조용히 recall에서 빠진다**(에러 없음).
  이런 transition을 추가하려면 재활성화 시 임베딩을 **재계산**하거나, compactStore의 strip 대상에서
  해당 행을 빼야 한다.
- **recall이 promoted 외 상태를 읽도록 넓히면** — 같은 이유로 downward 행이 결과에 섞이는데
  랭킹 불가(임베딩 없음)다.

metadata 행 자체는 남으므로 `list()`/`stats()`/graph export는 영향 없다 — 손상되는 건 **오직 벡터
recall 자격**뿐이고, 그것도 위 전제가 깨질 때만이다. strip은 idempotent(`embedding.length > 0`
가드)라 재실행/재드레인은 안전하다. 관련: [[rotation-must-respect-consumer-offset-not-just-its-own]].
