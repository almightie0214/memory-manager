---
summary: createVerifyHelpers({expectedChecks}) counts step()/stepAsync() calls, NOT assert() calls — adding asserts inside an existing step must NOT bump the number, and "N checks not run" after your change means you over-bumped it (or a step crashed before registering), not that asserts were skipped.
tags: [verify, test-harness, R19]
---

# expectedChecks는 step 수다 — assert 수가 아니다

> 출처: R19-T04. 기존 step 안에 assert 5개를 추가하며 expectedChecks를 117→122로 올렸더니
> 전부 green인데 `5 checks not run`이 찍혔다.

- `scripts/verify-lib.mjs`의 `createVerifyHelpers`는 `checks[]`에 **step 단위**로 push하고,
  `printChecks()`가 `expectedChecks > checks.length`일 때 "N checks not run"을 출력한다.
  `assert()`는 실패 시 throw만 하고 아무것도 세지 않는다.
- 따라서: **기존 step에 assert만 추가 → expectedChecks 불변.** 새 `step()`/`stepAsync()`를
  추가할 때만 +1.
- "N checks not run"의 의미 두 가지를 구별하라: (a) expectedChecks를 잘못 올렸다,
  (b) 앞선 step이 throw해서 뒤 step들이 실행되지 못했다(진짜 게이트 실패). exit code와
  FAIL 줄로 판별한다.
