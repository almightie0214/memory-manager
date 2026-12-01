---
summary: A DrainSummary-style diagnostic channel's `lastError` must carry the message of whatever STOPPED the run (retryable outage / fatal error), NOT the last per-marker poison failure — else the rendered stopReason and its message drift and misattribute an unrelated failure to the stop reason.
tags: [memory-pipeline, drain, error-handling, reporting]
---
# lastError tracks the stop reason, not per-marker poison

> 출처: A3-T03 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A3). DrainSummary에 poison
> failure 채널(`failures`)과 종료 이유(`stopReason` + `lastError`)를 더할 때 나온 attribution 규칙.

## TL;DR

- 드레인은 두 종류의 "에러"를 만난다: (a) **poison** 실패 — non-retryable, marker는 advance하지만
  아무것도 못 만듦(계속 진행), (b) **stopping** 이벤트 — retryable 아웃테이지 break나 fatal
  catch로 드레인 자체가 멈춤.
- 이 둘을 **다른 채널**로 보고한다. poison은 `failures` 카운트로만 세고(상세는
  candidate-errors.jsonl), `lastError`는 오직 (b)를 세팅하는 지점(retryable break, whole-drain
  catch)에서만 갱신한다.
- **함정:** poison의 `failed` 메시지로도 `lastError`를 갱신하면, phase (a)가 retryable로 break해
  `stopReason="retryable-failure"`가 확정된 뒤 phase (b) poison이 `lastError`를 덮어써서, 렌더된
  "Ollama unreachable (retryable) — <메시지>"의 메시지가 무관한 poison 실패가 된다. stopReason과
  그 메시지의 attribution이 어긋난다.
- 규칙: **`lastError`는 stopReason의 원인 메시지다.** stopReason이 "empty"면(끝까지 드레인)
  `lastError`는 undefined여야 한다 — poison이 아무리 많아도. process_pending의 렌더는 그래서
  `failures>0`은 별도 문장("N FAILED — see candidate-errors.jsonl")으로, `lastError`는
  retryable/error stopReason에만 붙인다.

관련: [[drain-offset-retryable-vs-poison]] (poison vs retryable 판정),
[[process-pending-loop-must-key-on-budget-not-pending]] (종료 루프는 budgetExhausted에만 반복).
