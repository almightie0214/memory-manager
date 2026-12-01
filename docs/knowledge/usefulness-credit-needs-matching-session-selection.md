---
summary: usedMemoryIds credit only lands if the id is in the session's recalledMemoryIds AND the register-side (begin_turn/registerRecalls) picks the same session finishTask.findSession later credits — both sides must share the task-preferred/newest-fallback tiebreaker or the echo is silently dropped.
tags: [store, sessions, usefulness]
---
# usefulness credit는 등록 측과 finish 측이 같은 세션을 골라야 떨어진다

> 출처: R5-T03 (리뷰 `docs/reviews/2026-07-02-r3-r4-implementation-review.md` §F3).
> 결론: `markSuccessfulUse`는 `usedMemoryIds ∩ session.recalledMemoryIds`만 credit하므로,
> id를 세션에 넣는 쪽과 credit하는 쪽이 **동일 세션을 지목**해야 신호가 산다.

## TL;DR

`begin_turn`은 세션을 만들지 않는다(R4: `start_task`만 세션 생성). 그래서 begin_turn recall을
credit 가능하게 하려면 `store.registerRecalls`가 열린 세션의 `recalledMemoryIds`에 union해야 한다
— 그런데 **어느 세션을 고르느냐가 `finishTask.findSession`과 반드시 일치**해야 한다.

## 본문

- `finishTask.findSession`(`src/store.ts`)은 active + project/harness 매칭 중 **task가 정확히
  같은 세션 우선, 없으면 최신(active[0])**을 고른다.
- `registerRecalls`가 task를 무시하고 최신만 고르면, 같은 project+harness에 active 세션이 둘일 때
  `begin_turn(task=B)`가 최신 세션 A에 union하지만 `finishTask(task=B)`는 B의 recalledMemoryIds로
  credit → 엇갈려서 echo가 **또** 조용히 버려진다(F3가 고치려던 증상이 동시-세션 형태로 부활).
- 그래서 `registerRecalls`는 begin_turn의 `task`를 받아 findSession과 **같은 tiebreaker**
  (task 우선, newest fallback)를 쓴다. 두 side를 함께 바꾸지 않으면 이 coupling이 깨진다.
- 일반 규칙: **usefulness 신호를 만드는 write와 그것을 소비하는 read가 서로 다른 selector를 쓰면
  신호가 사라진다.** 한쪽 selector를 바꾸면 다른 쪽도 같이 본다.
- 부수: undefined scope 필드(project/harness 없음)는 "match any"라 unscoped begin_turn이 무관한
  세션을 건드릴 수 있다 — 이는 finishTask의 기존 `undefined ⇒ match-any` 계약과 동일하므로 회귀가
  아니다(둘을 같이 바꿀 때만 유효).
