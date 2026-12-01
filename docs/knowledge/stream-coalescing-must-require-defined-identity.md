---
summary: Coalescing "consecutive same (harness, cwd) checkpoints" must require a truthy harness AND cwd on both markers — a bare `a.harness===b.harness && a.cwd===b.cwd` matches undefined===undefined and wrongly fuses identity-less markers (hookless finish_task drains from different repos) into one extraction.
tags: [memory-pipeline, drain, coalescing, cross-project]
---
# Stream coalescing must require a DEFINED (harness, cwd), not undefined===undefined

> 출처: R10-T02 (설계 `docs/design/R10-drain-load-control.md` §D2). 결론: drain의 same-stream
> coalescing에서 "스트림 동일" 판정을 순진하게 `a.harness===b.harness && a.cwd===b.cwd`로 쓰면,
> harness/cwd가 **둘 다 없는** 마커끼리 `undefined===undefined`로 매칭되어 하나의 run으로 병합된다.

## TL;DR

- R10-D2는 같은 `(harness, cwd)` 스트림의 연속 pending checkpoint를 한 run으로 묶어 **최신 1개만
  LLM 추출**한다. 판정 함수를 `a.harness===b.harness && a.cwd===b.cwd`로만 쓰면 `undefined`끼리도
  같다고 나온다.
- cwd 없는 마커는 project를 pin하지 않고 **unscoped time-window fallback**으로 추출된다
  ([[drain-offset-retryable-vs-poison]]의 부수 규칙). 그런 마커 둘을 병합하면 서로 무관한 증거
  (같은 dataDir을 공유하는 다른 repo의 hookless `finish_task` drain 등)를 한 window로 합쳐버린다.
- 올바른 판정: **양쪽 모두 truthy harness AND cwd**일 때만 coalesce. identity 없는 마커는 각자
  단독 run으로 남아 개별 추출된다:
  ```ts
  const sameStream = (a, b) =>
    Boolean(a.harness) && Boolean(a.cwd) && a.harness === b.harness && a.cwd === b.cwd;
  ```

## 본문

- 이 함정은 조용하지 않다 — 기존 integration 테스트("weak evidence and conflicts remain
  candidates")가 harness/cwd 없는 **Stop 2개**를 큐잉하고 **2번 추출 → 2 candidate**를 기대한다.
  순진한 `sameStream`은 그 둘을 한 run으로 병합해 **추출 1회 → candidate 1개**로 만들어 테스트를
  깬다. 즉 회귀 테스트가 이미 이 경계를 인코딩하고 있었다.
- 왜 계약에 부합하나: R10-D2가 겨냥한 사건은 Claude가 **턴마다 Stop**을 쏘는 경우인데, 그 Stop은
  **항상 harness와 cwd를 싣는다**. coalescing은 그 정의된 스트림에만 필요하다. identity 없는
  마커는 애초에 "하나의 연속 증거 스팬"을 이루지 않으므로 병합 대상이 아니다.
- 일반 교훈: "같은 X끼리 묶어라"에서 X가 optional 필드일 때, `undefined===undefined`를 "같음"으로
  세지 않도록 **정의됨(defined) 조건을 먼저** 건다. minimalism보다 cross-project 안전이 우선이다.
