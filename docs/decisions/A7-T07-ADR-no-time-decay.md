# 시간 기반 recall decay는 비목표 — `lastUsedAt` 필드 제거

> 출처: A7-T07 (설계 [docs/plans/2026-07-04-audit-milestones.md](../plans/2026-07-04-audit-milestones.md) §A7). 상태: accepted.

## Context

`markSuccessfulUse`가 크레딧마다 `AgentMemory.lastUsedAt`을 stamp했지만, 랭킹(`boostFactor`)·
아카이브·stats 어디도 그 값을 읽지 않았다 — 소비자 없는 죽은 필드였다. 감사 발견
"lastUsedAt is written but never read — no decay consumer exists". 태스크는 둘 중 하나를 요구했다:
(a) `boostFactor`에 시간 기반 staleness 배수를 배선하거나, (b) 필드를 삭제하고 decay 연기를
비목표로 명시.

## Decision

**(b)를 택한다.** `lastUsedAt`을 스키마(`src/types.ts`)·writer(`src/store.ts`
`markSuccessfulUse`)에서 제거하고, 시간 기반 recall decay / staleness 페널티를 Overview의
**명시적 비목표**로 확정한다.

**계약:** recall 랭킹은 *사용 증거*(`finish_task(usedMemoryIds)`/hook echo가 올리는
`usefulness`)만 부스트한다. memory가 단지 *오래되었다는 이유*로는 감점하지 않는다. 시간 기반
감쇠가 실제로 필요하다는 실측 근거가 생기기 전까지 `boostFactor`에 시간 항을 도입하지 않는다.

## Consequences

- **금지:** `boostFactor`(및 recall/아카이브)에 wall-clock 나이 기반 항을 speculative하게 추가하는 것.
  Overview 원칙 1(Evidence first)과 일관 — 감쇠는 시간이 아니라 후속 *증거*를 따른다.
- Overview line 86 문구를 "랭킹은 시간이 아니라 나중 사용 증거를 따른다"로 명확화하고,
  §명시적 비목표에 시간 기반 decay 항을 추가했다.
- 죽은 필드를 참조하던 설계 서술을 함께 정리: [hooks/README.md](../../hooks/README.md),
  [docs/design/R6-hook-usefulness-echo.md](../design/R6-hook-usefulness-echo.md)의 "sets `lastUsedAt`" 제거.
- knowledge [drain-reset-gates-nonidempotent-not-marker-age.md](../knowledge/drain-reset-gates-nonidempotent-not-marker-age.md)는
  `lastUsedAt`을 marker-age 게이트로 *쓰지 말라*는 논거였으므로 이 삭제와 모순되지 않는다 —
  오히려 그 함정 자체가 사라진다(역사적 교훈으로 doc은 보존).
- 회귀 가드: `scripts/verify.mjs`의 기존 단언을 "successful use 후 `lastUsedAt`이 `undefined`"로
  뒤집어, 필드가 다시 stamp되면 게이트가 실패하게 고정했다.
