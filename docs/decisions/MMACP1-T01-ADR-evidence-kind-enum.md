# Learning evidence kind는 폐쇄 enum이다

> 출처: MMACP1-T01 ([actor-control learning peer plan](../plans/2026-07-27-001-actor-control-learning-peer-plan.md)). 상태: accepted.

## Context

`LearningEvidenceBundle`은 raw log나 임의 사용자 문자열을 저장하지 않는 bounded safe evidence
경계다. `text`만 고정 outcome marker로 제한하고 같은 record의 `kind`를 임의 문자열로 두면,
credential·PII·절대 경로·raw arguments가 `kind`를 통해 그대로 durable state에 들어갈 수 있다.

## Decision

`observations[*].kind`와 `counterevidence[*].kind`는
`action | build | check | gate | review | terminal | test | validation | verification` 중 하나여야 한다.
MM은 이 목록 밖의 bundle을 receipt 발급 전에 거부하고 민감한 원문을 quarantine에도 기록하지 않는다.

## Consequences

AR producer와 향후 schema revision은 임의 kind 문자열을 보내지 않는다. 새 evidence class가 필요하면
schema/consumer capability를 함께 갱신해 enum을 명시적으로 확장한다.
