---
summary: Removing a field from an MCP tool's zod inputSchema does not reject callers that still pass it — zod strips unknown keys silently, so tool behavior changes with no error; fixtures/callers that relied on the old field must be migrated in the same task.
tags: [mcp, zod, testing, trust-model]
---
# Removing a zod schema field strips it silently, not loudly

> 출처: R3-T02 (설계 `docs/design/R3-memory-trust-durability.md` §T1). 결론: 스키마에서 필드를 빼면 그 필드를 계속 넘기는 호출자는 에러 없이 조용히 무시된다 — 같은 태스크에서 호출자/픽스처를 함께 이관해야 한다.

## TL;DR
`server.registerTool` 의 zod object schema는 기본이 `.strip()`이다. inputSchema에서 `state`를 지워도, 여전히 `state`를 넘기는 호출은 **거부되지 않고 조용히 그 키만 떨어진 채** 실행된다. 즉 boundary 강제는 되지만, 옛 값에 의존하던 코드는 런타임 에러 없이 동작이 바뀐다.

## 본문
R3-T02에서 `remember`/`record_failure` 스키마의 `state`를 제거해 외부 호출자가 상태를 지정하지 못하게 했다(승격은 `transitionMemory` 단일 통로). 그런데 `scripts/verify.mjs`의 seed 헬퍼가 MCP `remember` 도구에 `state: "promoted"`를 넘기고 있었다 — 스키마 제거 후 이 인자는 zod가 조용히 떨궈서 seed가 전부 `candidate`로 생성되고, 후속 `recall`/`begin_turn` 테스트(promoted만 회수)가 침묵 없이 깨진다.

교훈: MCP 도구 스키마에서 필드를 빼는 변경은 "호출자가 그 필드를 못 넘김"이 아니라 "넘겨도 무시됨"이다. 그러므로 그 필드에 의존하던 모든 호출자·픽스처를 같은 태스크에서 새 계약으로 이관해야 한다. 여기서는 seed 헬퍼를 `validate_memory → promote_memory` 명시 2단계로 승격하도록 고쳤다(설계 상태모델과 일치). 확인 방법: `npm run verify` — recall/begin_turn 스텝이 seed를 실제로 회수하는지가 회귀 가드다.
