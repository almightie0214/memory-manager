---
summary: Prefixing a normalizer (normalizeState) before a oneOf allowed-values check only rescues *known* legacy vocab; a truly-unknown value still hits oneOf's fallback, so that fallback must itself be non-destructive or the destructive default T7 warns about is still reachable.
tags: [parser-defense, trust-model, correction]
---
# normalizeState before oneOf still needs a safe fallback

> 출처: R3-T03 (설계 `docs/design/R3-memory-trust-durability.md` §T7). 결론: 정규화기를 앞세워도 fallback이 파괴적이면 unknown 값은 여전히 파괴적으로 떨어진다.

## TL;DR
T7은 correction LLM 출력을 `normalizeState`에 통과시켜 legacy vocab(`pending`/`archived`/`rejected`)이 파괴적 기본값으로 떨어지지 않게 하라고 요구한다. 하지만 `oneOf(normalizeState(v), allowed, fallback)`에서 legacy가 아닌 *진짜 미인식* 값(오타·신규 어휘 `active` 등)은 `normalizeState`가 그대로 통과시키고 `oneOf`가 `fallback`으로 떨어뜨린다. fallback이 `"deprecated"`(=downward state)이면 correction이 실제로 상태를 내려버려, T7이 막으려던 "파괴적 기본값"이 여전히 살아 있다.

## 본문
`normalizeState`는 알려진 매핑(`archived→deprecated` 등)만 처리하고 모르는 값은 as-is로 흘린다. 그래서 파서 방어를 정규화기 한 겹으로 끝내면 안 되고, **fallback 자체가 안전해야** 한다. R3-T03에서는 correction의 `targetState` fallback을 `"deprecated"`에서 `"candidate"`로 바꿨다 — `"candidate"`는 `downwardStates`에 없으므로 `applyCorrectionHint`의 downward-only 가드(`downwardStates.has(target) && allowedTransitions[state].includes(target)`)가 상태변경을 건너뛰고, correctionNote만 기록한다(T4의 invalid-target 경로와 동일). 즉 미인식 타깃 = no-op.

교훈: enum 방어에서 "정규화기를 앞에 붙였으니 안전"은 착시다. 정규화기는 *매핑 가능한* 입력만 구제한다. 미인식 입력의 안전은 **fallback 값의 선택**이 결정한다 — 파괴적 액션을 트리거하는 상태를 default로 두지 않는다. 확인: `npm run verify`의 correction top-1 스텝(legacy `rejected` 픽스처가 downward로 매핑되는지)이 회귀 가드다.
