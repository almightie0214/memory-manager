---
summary: The Stop/hook payload's session id is canonically `session_id` (snake_case); `sessionId` is only the fallback spelling, so any new consumer joining outcomes off the Stop payload must read `payload.session_id ?? payload.sessionId` — reading `sessionId` alone silently never binds a Claude session, so an E3 error-outcome veto is missed.
tags: [hook, payload, session, recall-eval, veto]
---
# Stop payload session id is `session_id`, not `sessionId`

> 출처: R15-T01 (label export, 설계 `docs/design/R15-recall-replay-eval.md` §E1). 오프라인 조인이
> hook_stop checkpoint payload에서 outcome을 세션에 바인딩할 때 나온 함정 (findings-only 리뷰 F1).

## TL;DR

- Claude harness의 Stop payload는 세션 식별자를 **`session_id`** (snake_case)로 싣는다. 코드베이스
  안의 camelCase `sessionId`는 **fallback 표기**일 뿐이다.
- 그래서 Stop payload에서 세션 id를 읽는 **모든** 지점은 `payload.session_id ?? payload.sessionId`
  순서로 읽어야 한다. 정본 사례: `store.ts` `resolveInjectionSet`, `hook.ts` `extractSessionId`.
- **함정:** 새 consumer가 `payload.sessionId`만 읽으면 Claude 세션에서는 **조용히 미바인딩**된다
  (undefined). label export에서는 이 때문에 rung-2 outcome index가 안 채워져 **E3 error-outcome
  veto가 누락**되고, 실패한 세션의 echo가 hit/miss로 오염된다. 테스트가 camelCase fixture만 쓰면
  이 버그를 못 잡는다 — fixture에 `session_id` 철자를 반드시 하나 넣는다.
- 주의: 같은 payload라도 `sessionOutcome`·`recallPointer`는 camelCase가 정본이다(MM이 붙이는 필드).
  snake_case는 **harness가 싣는 원본 필드**(`session_id`)에만 해당한다 — 필드 출처로 철자를 판단한다.

관련: [[usefulness-credit-needs-matching-session-selection]] (세션 교집합으로만 credit이 land).
