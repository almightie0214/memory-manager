---
summary: status.ts's pure helper tests (formatLogLine/deriveBacklog/tailReadStart/assembleHeader) live in verify-offline.mjs, NOT verify.mjs — so changing a helper's signature/contract must update verify-offline.mjs even when a task's touches tag only names verify.mjs.
tags: [status-cli, verify, test-location, R13]
---

> 출처: A4-T07 — status CLI 스윕. 감사 설계서(§A4-T07)의 wave 태그가
> `{touches: src/status.ts, scripts/verify.mjs}`로 선언돼 있고 "최소 검증을 verify.mjs에 추가"라고
> 적었지만, 실제로 status의 순수 helper 테스트 스텝("status CLI pure helpers …", R13-S)은
> `scripts/verify-offline.mjs`에 있다(`dist/status.js`를 import하는 no-mock-http lane).

status.ts의 export 순수 helper(`formatLogLine`·`deriveBacklog`·`tailReadStart`·`assembleHeader`)는
mock http가 필요 없으므로 **verify-offline lane**에서 검증된다. 따라서:

* helper의 시그니처/반환 계약을 바꾸면(예: `deriveBacklog` 입력을 `errorTexts: string[]` →
  `errors: {file,text}[]`로, `PipelineInfo`에 `errorCounts` 추가) **반드시 verify-offline.mjs의
  기존 스텝을 함께 갱신**해야 게이트가 green으로 유지된다. verify.mjs만 보고 있으면 verify-offline이
  깨진 걸 놓친다(테스트 약화 = AGENTS 하드 금지).
* 설계서 touches 태그가 `scripts/verify.mjs`만 지목해도, 순수 helper 변경은 verify-offline.mjs를
  건드릴 수밖에 없다 — 태그는 wave 스케줄링 힌트일 뿐, **레포가 source of truth**다. 순수 store/text
  변경은 `verify:offline`부터 돌려 확인한다.
* mock HTTP가 필요한 store-drain/process_pending류 테스트만 verify.mjs(통합 lane)에 둔다
  (verify-offline.mjs:3의 'NO mock http server' 계약).

부수: `npm run verify` 1차 실행이 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`
(win/async.c:94)로 죽는 건 status와 무관한 Windows/Node libuv teardown flake다 —
[[windows-process-exit-libuv-assertion-flake]]. 재실행하면 통과한다.
