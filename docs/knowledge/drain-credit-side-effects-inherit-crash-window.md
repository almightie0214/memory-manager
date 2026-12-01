---
summary: Any drain-time side effect that rides the checkpoint offset advance (the offset persists once AFTER the loop, not per-marker) inherits a crash-window double-apply — safe only if the side effect is idempotent or gate-absorbed; a blind counter bump (markSuccessfulUse) is not, so name the ceiling.
tags: [memory-pipeline, drain, usefulness, crash-safety]
---
# Drain-time side effects inherit the offset-advance crash window

> 출처: R6-T02 (설계 `docs/design/R6-hook-usefulness-echo.md` §H3-H5). 결론: `runDrain`의
> checkpoint 루프는 offset을 **루프가 끝난 뒤 한 번** persist한다. 그래서 루프 안에서 일으키는
> 모든 side effect는 "effect 실행 → (crash) → offset 미persist → 다음 drain 재실행"이라는 창을
> 공유한다. idempotent거나 gate로 흡수되지 않는 side effect는 그 창에서 중복 적용된다.

## TL;DR

- offset persist가 per-marker가 아니라 post-loop라, credit/extract 같은 side effect는 실행과
  offset 전진 사이에 crash하면 재-drain에서 **다시** 적용된다.
- extraction은 candidate write가 conflict/validation gate로 흡수되어 재실행이 무해하다.
- `markSuccessfulUse`는 무-gate `usefulness += 1`이라 흡수 장치가 없다 → crash 창에서 rare +1 drift.
- "retryable Ollama outage 재시도"와 "crash 후 재-drain"은 **다른 창**이다. 전자는 credit이 extract
  false(advance) 뒤에만 돌기 때문에 안전(원래 안 돌았음); 후자는 credit이 이미 돌았기 때문에 위험.
  "at-most-once"라고 뭉뚱그리면 후자를 과장한다.

## 본문

- `src/store.ts` `runDrain` (a) 페이즈: `for (...cpOffset++) { extract; if hook_stop creditStrongEcho; }`
  다음에 `writePipelineState(cpOffset)`. offset은 루프가 다 돈 뒤에만 파일에 쓰인다.
- 그래서 crash-safety 판단은 side effect 하나하나가 아니라 **"재-drain이 이걸 또 해도 되는가"**로
  한다. 이 파이프라인의 기존 자세(`rotatePending` crash-order 주석, [[drain-offset-retryable-vs-poison]])는
  "crash 후 이미 본 레코드 재처리 → at-most-once gate가 흡수"를 명시적으로 수용한다.
- 새 drain-time side effect를 추가할 때 체크: (1) 재실행이 흡수되는가(dedup/conflict/state gate)?
  (2) 아니면 최소한 무해한가(advisory·자기보고 카운터의 rare drift 등)? 둘 다 아니면 per-marker
  credited-ledger나 per-marker offset persist로 올려야 한다.
- R6-T02는 (2)로 판정: usefulness는 self-reported advisory boost 카운터라 rare +1 drift가 허용
  범위. 그래서 엄격한 crash-safe 구조를 더하지 않고 `ponytail:` 주석으로 **ceiling과 업그레이드
  경로(credited-ledger)를 명시**했다. 코드/설계가 "at-most-once"를 과장하지 않게 문구도 좁혔다.
- 관련: credit이 실제로 떨어지려면 등록 측·소비 측 selector가 맞아야 한다는 별개 함정은
  [[usefulness-credit-needs-matching-session-selection]]. 이 문서는 그와 직교하는 *crash 창* 문제다.
