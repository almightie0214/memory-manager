---
summary: scripts/verify.mjs·verify-offline.mjs는 모든 코드 태스크가 사실상 건드리는 허브 write-set이다 — 테스트 배치는 touches 태그가 아니라 lane 계약(mock-http 유무)이 결정하므로, 두 스크립트를 갈라 wave 병행을 만들면 미선언 overlap으로 relay가 정지한다. 코드 태스크 touches엔 verify 스크립트 둘 다 선언(=코드 태스크 직렬), 병행은 문서 태스크끼리만.
tags: [queue, wave, touches, verify, hub-file]
---

# verify 스크립트는 허브 write-set — touches로 가르지 말 것

## 사건 (2026-07-05, A4 wave 3연속 정지)

relay가 같은 이유로 세 번 정지했다(`.relay/errors.log`):

1. `scripts/verify.mjs`를 A4-T04와 A4-T05가 모두 변경 — T04 태그는 verify-offline.mjs만 선언
2. `scripts/verify-offline.mjs`를 A4-T06과 A4-T07이 모두 변경 — T07 태그는 verify.mjs만 선언
3. 재시작 후 2와 동일 재발 (태그가 큐에 그대로라 같은 wave가 다시 짜임)

두 worker 모두 작업은 완료하고 `success`를 선언했지만, wave 통합의 미선언 overlap 검출이
data-loss 방지로 전량 폐기했다(작업물은 `.relay/salvage/*.patch`로 백제 → 수동 적용으로 회수).

## 근본 원인

**테스트가 어느 verify 스크립트에 들어가는지는 태그가 아니라 lane 계약이 결정한다.**
순수 helper 테스트는 verify-offline.mjs(no-mock-http lane), mock http가 필요한
통합 테스트는 verify.mjs다 — [[status-pure-helper-tests-live-in-verify-offline]] 참고.
태스크를 seed하는 쪽은 이 배치를 미리 정확히 예측할 수 없고, worker는 태그가 아니라
레포 구조(source of truth)를 따라 올바른 lane에 테스트를 넣는다. 따라서 verify.mjs와
verify-offline.mjs를 서로 다른 태스크에 갈라 선언해 wave 병행을 만들면, 실제 write-set이
선언을 넘는 순간 미선언 overlap 정지가 난다. write-set 서로소는 병행의 *필요조건*이지
*충분조건*이 아니다(auto-relay M57) — 이 레포에서 verify 스크립트는 그 반례의 허브 파일이다.

## 규칙 (태스크 seed 시)

* **코드 태스크의 touches엔 `scripts/verify.mjs, scripts/verify-offline.mjs`를 둘 다 선언한다.**
  결과적으로 코드 태스크끼리는 전부 overlap → relay가 직렬화한다. 이것이 이 레포의 진실이다.
  (`{solo}`도 같은 효과지만, touches 선언이 "왜 직렬인지"를 자기서술한다.)
* **wave 병행은 verify 게이트가 없는 문서 태스크끼리만** 기대한다(doc-only 면제).
* relay wave는 큐의 contiguous disjoint prefix로만 형성되므로(auto-relay driver),
  인접 pending 쌍만 위험하다 — 하지만 큐는 줄어들며 인접이 계속 바뀌니 개별 쌍 분석 대신
  위 규칙을 일괄 적용한다. 2026-07-05에 pending 코드 태스크(A4-T08~A7) 태그를 이 규칙으로
  정규화했다.
* A7-T01(verify 공용 라이브러리 추출)이 끝나면 `scripts/verify-lib.mjs`도 같은 허브로 취급한다.
