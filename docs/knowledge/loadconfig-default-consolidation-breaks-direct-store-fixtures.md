---
summary: Consolidating a config default into loadConfig (removing store.ts's `?? fallback`) breaks every verify.mjs fixture that constructs MemoryStore directly with a partial config — they bypass loadConfig, so the omitted field becomes undefined at runtime (e.g. promptBudget(undefined) → NaN trim). Fixtures must supply the field.
tags: [config, verify-scripts, defaults]
---
# loadConfig 단일 소유화는 store를 직접 생성하는 fixture를 깨뜨린다

> 출처: A5-T04 (설계 docs/plans/2026-07-04-audit-milestones.md §A5). 결론: store.ts의 `?? DEFAULT`
> fallback을 제거해 loadConfig를 단일 소유로 만들면, loadConfig를 우회하는 테스트 fixture가 그 필드를
> 직접 공급해야 한다.

## TL;DR

`src/store.ts`가 갖던 `this.config.extractCtx ?? DEFAULT_EXTRACT_CTX` / `extractModel ?? "llama3.2"`
같은 **재명세 기본값을 제거**하면, production 경로(항상 `loadConfig()` 경유)는 무영향이지만
`scripts/verify.mjs`의 22개 config 리터럴처럼 **`new MemoryStore({...})`를 부분 config로 직접
생성하는 fixture**는 그 필드가 `undefined`가 된다. `extractCtx=undefined`면 `promptBudget(undefined)`가
`NaN` 예산을 만들어 `trimEventWindow`가 창을 단일 이벤트로 깎아 `evidence.eventIds`가 어긋난다 —
증상이 config가 아니라 추출 결과에서 터져 원인 추적이 어렵다.

## 본문

- **loadConfig 우회 지점을 먼저 grep한다.** default 통합 전에 `new MemoryStore(` / 해당 필드명을
  `scripts/**`에서 찾아, fixture가 그 필드를 명시하는지 확인한다. 명시 안 하면 통합과 같은 커밋에서
  fixture에 값을 추가한다(이전 fallback과 동일한 값을 넣으면 behavior 불변).
- **touches 태그 함정.** A5-T04의 touches는 `verify-offline.mjs`만 선언했지만, store.ts default
  제거가 `verify.mjs`를 깨뜨렸다. 코드 태스크는 store.ts 공유로 직렬화되므로 verify.mjs 편집은
  merge-safe였다 — 하지만 게이트 통과가 하드 요구이므로 write-set 밖이라도 고쳐야 했다.
  ([[verify-scripts-are-hub-write-set]]: 코드 태스크 touches엔 verify 스크립트 둘 다 선언하는 게
  원칙이다.)
- 같은 함정은 A7의 store 단순화/default 통합 태스크에서 재발할 수 있다.
