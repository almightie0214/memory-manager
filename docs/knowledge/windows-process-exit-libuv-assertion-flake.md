---
summary: On Windows/Node 24, process.exit(0) after fetch traffic can rarely die in libuv teardown (async.c UV_HANDLE_CLOSING assertion) even with zero in-flight work — keep per-embed/incremental persist so the crash is loss-free, and make hook-spawning tests assert converged state, never one call's exit code.
tags: [hook, node, windows, fail-open]
---
# Windows process.exit teardown can assert in libuv after fetch traffic

> 출처: R11-T01 (설계 `docs/design/R11-repo-knowledge-recall.md` §K1). 결론: exit-후-teardown
> crash는 hook 로직으로 못 막는다 — 손실 없게(per-persist) 설계하고, 게이트는 수렴을 단언한다.

## TL;DR

verify 중 `dist/hook.js`가 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING),
file src\win\async.c, line 94`로 죽었다(Node v24.16.0, Windows). 조사 결과 **모든 embed와
persist가 완료되어 인덱스에 bank된 뒤**, 말미 `process.exit(0)`의 libuv teardown에서 터진
플랫폼 race였다 — in-flight fetch가 없어도 발생한다(빈도 ~1/30). R4 이래 존재한 "fetch 후
explicit exit" 경로 전체가 같은 노출을 가진다.

## 본문

- **로직으로 예방 불가.** 명시적 `process.exit(0)`은 budget-race의 in-flight fetch 때문에
  계약상 필수([[hook-budget-race-needs-explicit-exit]])이고, crash는 idle 소켓/threadpool
  straggler와 loop teardown 사이의 Node/libuv race라 애플리케이션 코드에서 순서를 제어할 수
  없다.
- **대응 1 — 손실 없게:** exit 직전까지의 작업을 증분 persist해 두면 crash는 무해하다(R11
  per-embed persist가 정확히 이 성질). "exit이 죽을 수 있다"는 relay의 8s exit-kill과 같은
  분류의 종료로 취급된다.
- **대응 2 — in-flight 최소화:** budget으로 embed를 버릴 때 외부 타이머 race만 쓰지 말고
  `embedText(..., timeoutMs)`로 fetch 자체를 abort해 소켓이 예산 밖에서 살아있지 않게 한다
  (teardown 시점의 활성 핸들을 줄인다 — crash 확률을 낮출 뿐 0은 아니다).
- **대응 3 — 게이트는 수렴 단언:** hook을 spawn하는 통합 테스트에서 한 호출의 exit code에
  의존하면 이 flake가 게이트를 무작위로 깨뜨린다. `execFileSync`를 try/catch로 감싸고
  루프-until-수렴으로 **결과 상태**(인덱스 내용)를 단언한다(verify.mjs `warmCall` 참고).
  단, 침묵/exit 0 계약 자체는 offline 게이트의 fail-open 테스트가 계속 단언한다.
