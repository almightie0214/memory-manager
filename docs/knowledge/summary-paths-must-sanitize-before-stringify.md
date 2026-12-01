---
summary: Summary/snapshot paths that stringify raw objects can bypass keyed secret masking; recursively sanitize before JSON.stringify.
tags: [sanitize, secrets]
---
# Summary paths must sanitize before stringify

> 출처: A1-T02 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A1). 결론: 요약/preview 경로도 raw object를 바로 `JSON.stringify`하지 말고 recursive sanitizer를 먼저 통과시킨다.

## TL;DR
`tool_response` 같은 summary path는 전체 payload sanitizer와 별도 경로라서, object를 먼저 stringify하면 `{ password: "x" }` 같은 keyed secret이 text masking만 거쳐 누출될 수 있다.

## 본문
A1-T02에서 `summarizeValue`가 non-string `tool_response`를 raw `JSON.stringify(value)`로 preview했다. 이 경로는 `sanitizeValue(nested, key)`를 타지 않으므로 secret-keyed value의 "형태 무관 무조건 mask" 규칙을 우회했다.

같은 종류의 summary/snapshot/preview 경로를 추가할 때는 `sanitizeValue` 같은 recursive sanitizer를 먼저 적용하고, 그 결과만 stringify한다. 문자열 입력은 기존 text masking을 그대로 거치면 된다.
