---
summary: Node 24's global fetch (undici) does NOT keep the event loop alive after responses are consumed, so a CLI that does fetch can use process.exitCode + natural exit instead of process.exit(0) — avoiding the libuv teardown assertion flake entirely.
tags: [node, windows, cli, fetch, exit, libuv]
---
# Node 24 fetch + natural exit avoids the libuv teardown flake

> 출처: R16-T01 (`docs/design/R16-relay-triggered-drain.md` §S1). `src/drain.ts` CLI 진입점이
> Ollama fetch 트래픽을 일으킨 뒤 안전하게 종료해야 했다.

## TL;DR

- [[windows-process-exit-libuv-assertion-flake]]는 `process.exit(0)`가 fetch 트래픽 이후
  libuv teardown에서 ~1/30 확률로 `UV_HANDLE_CLOSING` assertion과 함께 죽는다고 기록한다.
  hook은 fail-open exit 0이라 이 flake가 무해하지만, **exit code가 relay 제어 신호인 CLI**에서
  false-fatal이 relay 루프를 깬다.
- 해결: `process.exit(0)` 대신 `process.exitCode = <code>`를 쓰고 **자연 종료**한다. Node 24의
  global fetch (undici)는 응답을 모두 소비한 뒤 keep-alive 소켓이 이벤트 루프를 잡지 **않는다**
  (별도 프로세스 서버 대상 fetch로 검증 — CLI 프로세스가 서버 close 없이 자연 exit함).
  그래서 `process.exit()`의 강제 teardown 없이도 결정론적으로 종료하며, exit code는 `process.exitCode`
  값이 된다.
- 치명적 에러만 `process.exitCode = 1`로 설정하고 나머지(정상·retryable·lock-held)는 0으로 자연
  종료. `main().catch`의 `process.exit(1)`는 loadConfig/생성자 같은 예외적 경로에만 쓴다.

## 본문

- 검증: 별도 프로세스의 stub HTTP 서버에 대해 `fetch` → `await response.json()` → 서버 close 없이
  종료 → 프로세스가 exit code 0으로 자연 종료함 (Node v24.16.0, Windows). undici의 keep-alive
  풀 소켓이 활성 handle로 남지 않으므로 이벤트 루프가 비어 종료된다.
- 주의: 이 성질은 Node 24에서 검증되었다. 구형 Node에서 undici 소켓이 루프를 잡을 수 있으며,
  그 경우 자연 종료가 hang된다. 만약 hang이 관찰되면 `process.exit(0)`로 돌아가고 flake를 감수
  (drain 작업은 exit 전 전부 persist되므로 loss-free).
- 일반화: **fetch 트래픽을 일으키는 CLI 진입점**은 `process.exit(0)` 대신 `process.exitCode` +
  자연 종료를 우선한다. hook처럼 exit code가 제어 신호가 아닌 fire-and-forget 프로세스는 기존
  `process.exit(0)` 패턴도 무방(flake가 무해).
- 관련: [[windows-process-exit-libuv-assertion-flake]] (flake 자체), [[win32-cmd-shim-spawn-needs-shell-and-quoting]] (CLI spawn).
