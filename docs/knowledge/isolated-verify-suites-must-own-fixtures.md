---
summary: 검증 suite를 child process로 격리하면 monolith의 암묵적 fixture 공유가 사라진다 — 각 suite가 server·env·temp fixture를 직접 만들고 finally에서 정리하며, parent는 exact manifest와 실행 step 수를 검증해야 false green을 막는다.
tags: [verify, process-isolation, fixture, false-green]
---

# 격리된 verify suite는 fixture도 직접 소유한다

> 출처: 2026-07-29 module-boundary refactor. 결론: callback만 suite로 옮기면 이전 monolith의
> 전역 server·env·temp 상태 의존이 끊겨 실패하므로, fixture ownership도 같은 경계로 옮겨야 한다.

## 관찰

- 하나의 긴 verifier에서는 앞선 step이 만든 HTTP server나 env가 뒤 step에서 우연히 보인다.
  child process suite로 분리하면 그 의존이 즉시 드러난다.
- callback 개수만 세면 선언한 suite 자체가 parent manifest에서 빠진 경우를 잡지 못한다.
  parent가 ordered suite manifest와 실제 child event의 이름·순서·개수를 함께 검증해야 한다.
- suite-local resource는 `finally`에서 정리한다. process exit은 누수의 backstop이지 정상 cleanup
  메커니즘이 아니다.

## 적용 순서

1. step을 응집된 domain suite로 묶는다.
2. 각 suite가 사용하는 server, env override, temp root를 그 suite 안으로 이동한다.
3. suite가 structured step event를 내보내고, parent가 exact manifest와 count를 대조한다.
4. 정상·throw·hard-exit·malformed-event 경로를 harness test로 고정한다.
