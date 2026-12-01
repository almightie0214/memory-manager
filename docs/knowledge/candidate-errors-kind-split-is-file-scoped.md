---
summary: candidate-errors.jsonl의 severity kind(skip|info|failure) 분류는 파일별 계약이다 — kind 없는 라인은 candidate-errors에선 legacy 버킷(cap 회전으로 소멸)이지만 hook-errors.jsonl에선 failure로 세야 한다. deriveBacklog는 파일명으로 kindAware를 분기하고, PipelineSnapshot 확장 시 verify-offline.mjs와 test/r18-t11의 errorCounts 어설션이 함께 깨진다.
tags: [memory-manager, pipeline, deriveBacklog, verify-offline, R20]
---

# candidate-errors kind 분류는 파일-스코프 계약

> 출처: R20-T01 — candidate-errors 성분 분리. logStoreError 레코드에 additive `kind`
> (skip|info|failure)를 쓰는 시점에 부여하고, deriveBacklog의 errorCounts를 실패만 세게 바꿨다.

## 핵심

- `logStoreError`가 쓰는 candidate-errors.jsonl은 **kind-aware**다: 각 행이 write 시점에 `kind`를
  받는다(bookkeeping-only/scoping-empty→skip, candidate-cap/deadline-deferred/echo-orphan/echo-veto
  →info, invalid JSON/timeout/unreachable/mirror/echo-credit/correction/drain/recall-log→failure).
- **hook-errors.jsonl은 전부 실패 성격**이라 `kind` 필드가 없다. 그래서 `deriveBacklog`는 파일명으로
  `kindAware = !/^hook-errors\.jsonl$/i.test(file)`을 분기해야 한다:
  - kind-aware 파일에서 kind 없는 행 → **legacy 버킷**(소급 재분류 대신 cap 회전으로 자연 소멸 —
    태스크가 요구한 "작은 구현").
  - kind 없는 파일(hook-errors 등)에서 kind 없는 행 → **failure**로 카운트.
- `PipelineSnapshot`은 additive로 `skippedCounts`/`infoCounts`/`legacyCounts`를 얻고 `errorCounts`는
  **failure만** 센다. status 상태줄은 `err N (skip M, info K, legacy L)`로 렌더. skip/info 기록
  자체는 절대 삭제 금지(공짜 전진·GC의 감사 흔적).

## 함정: PipelineSnapshot 확장은 두 테스트를 깬다

`errorCounts`가 raw 라인 총계에서 failure-only로 바뀌면:
- `test/r18-t11-pipeline-snapshot.test.mjs`의 `errorCounts` deepEqual (parity 검증)
- `scripts/verify-offline.mjs`의 "status CLI pure helpers … (R13-S)" 스텝 안 deriveBacklog 어설션
  (`candCount?.count === 2` 류) — grep이 파일명으로 잘 안 잡히니 실행해서 확인해야 한다.

둘 다 fixture에 `kind`를 심고 새 버킷 어설션을 추가해 갱신한다. 기존 step 안에 assert만 추가하면
`expectedChecks`는 그대로 둔다([[verify-expectedchecks-counts-steps-not-asserts]]).

## 타입으로 회귀 봉쇄

`logStoreError(entry: StoreErrorRow | StoreErrorRow[])`에서 `StoreErrorRow = { kind: StoreErrorKind }
& Record<string, unknown>`로 kind를 **필수**로 만들면, 새 호출 사이트가 kind를 빠뜨려 조용히
failure-inflating "no kind" 경로로 빠지는 걸 컴파일 타임에 막는다. sweepEchoFiles의 `orphans` 배열도
`StoreErrorRow[]`로 선언해야 한다.
