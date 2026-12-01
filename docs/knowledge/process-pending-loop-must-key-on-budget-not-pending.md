---
summary: process_pending's loop-until-drained must repeat on "budget was the limiter with work still pending", NOT on "anything still pending" — a retryable Ollama outage leaves markers pending forever, so the naive condition spins the tool call infinitely against a dead daemon.
tags: [memory-pipeline, drain, budget, ollama, error-handling]
---
# process_pending's drain loop keys on budget-exhaustion, not raw pending-state

> 출처: R10-T01 (설계 `docs/design/R10-drain-load-control.md` §D1). 결론: per-drain 추출 예산을 걸면
> `process_pending`은 "다 빌 때까지" 라운드를 돌아야 하는데, 종료 조건을 잘못 잡으면 Ollama가 죽었을 때
> 무한 루프가 된다.

## TL;DR

- `drainPending()` 1회는 최대 `SELF_IMPROVE_DRAIN_BUDGET`개의 LLM 추출만 하고 나머지는 다음 drain으로
  넘긴다. `process_pending`은 "drain-it-all" 밸브라 라운드를 반복해야 한다.
- 종료 조건을 **"pending이 남아있나?"**로 잡으면 안 된다. retryable 실패(Ollama 미기동)는 marker를
  **영구히** pending으로 남긴다([[drain-offset-retryable-vs-poison]]) — 그 조건은 죽은 daemon을 상대로
  tool 호출을 무한 반복시킨다.
- 올바른 조건: **"예산이 한계였고(remaining===0) 아직 할 일이 남았나?"**. 이것만 참일 때 다음 라운드를
  돈다. retryable break는 `remaining > 0`로 빠져나오므로 `budgetExhausted=false` → 루프가 멈춘다.

## 본문

- `runDrain`은 `{ checkpoints, extractions, budgetExhausted }`를 반환한다.
  `budgetExhausted = remaining === 0 && (cpOffset < checkpoints.length || evOffset < events.length)`.
  `remaining`이 0까지 내려가려면 실제 LLM 추출(`extracted:true`)이 있어야 하고, `extracted:true`는 항상
  `retry:false`와 함께 반환된다(retryable break는 `remaining--` 이전에 loop를 빠져나감). 따라서
  `budgetExhausted:true`인 매 라운드는 유한한 backlog에서 offset을 최소 1 전진시켜 **반드시 수렴**한다.
- 반대로 Ollama가 죽으면 첫 추출이 retryable → `break`, `remaining`은 budget 그대로(>0) →
  `budgetExhausted:false` → `process_pending`이 1라운드 후 멈춘다. 스핀 없음.
- 왜 "예산 한계"를 종료 신호로 쓰나: drain이 자연 종료(끝 도달 / retryable break)했다면 **다시 돌려도
  같은 결과**다(추가 진전 없음). 오직 예산이 잘라서 멈췄을 때만 다음 라운드가 새 일을 한다.
- 부수 결정: 예산은 phase (a) checkpoint 추출과 phase (b) correction 스캔이 **공유**한다. 둘 다
  `generateJson`을 호출하므로, "tool 호출 지연 상한 = 예산 × generate timeout"을 지키려면 한 카운터로
  묶어야 한다. phase 하나만 걸면 다른 phase의 backlog가 상한을 뚫는다.
- 무비용 advance(빈 window·echo-credit-only marker·hint 없는 prompt)는 예산을 소모하지 않는다 —
  `extractFromCheckpoint`/`scanCorrection`이 `extracted` 플래그를 LLM 호출 직전에만 true로 세팅해
  구분한다. crash-window 불변은 불변([[drain-credit-side-effects-inherit-crash-window]]): 예산은
  루프 횟수만 제한하고 offset persist 시점(post-loop 1회)은 안 건드린다.
</content>
