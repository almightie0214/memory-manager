---
summary: execFileSync blocks the Node event loop, so a CLI spawned by it that talks to a stub HTTP server in the SAME test process starves the server of requests (ETIMEDOUT) — use async execFile instead.
tags: [testing, execfile, stub-server, integration]
---
# execFileSync starves an in-process stub HTTP server

> 출처: R16-T01 (`docs/design/R16-relay-triggered-drain.md` §V). `scripts/verify.mjs`에서
> `dist/drain.js` CLI를 stub Ollama(같은 프로세스의 `createServer`) 대상으로 테스트할 때 발생.

## TL;DR

- `child_process.execFileSync`는 **동기 블로킹** 호출이다 — 호출 중 Node 이벤트 루프가 멈춘다.
- 테스트 프로세스 안에서 `createServer`로 stub Ollama를 띄우고, `execFileSync`로 CLI를 spawn하면:
  CLI가 stub 서버에 fetch → stub 서버의 `request` 이벤트가 **이벤트 루프가 멈춰서** 발화하지 못함
  → CLI의 fetch는 응답을 받지 못하고 `execFileSync`의 30s 타임아웃(ETIMEDOUT)이 먼저 터진다.
- 해결: `child_process.execFile`(비동기) + Promise 래퍼를 쓴다. `execFile`은 spawn 후 즉시
  반환해 이벤트 루프가 돌고, stub 서버가 CLI의 요청을 처리할 수 있다. 콜백의 `error` non-null =
  비0 exit code.

## 본문

- 기존 `process_pending` 통합 테스트는 MCP `StdioClientTransport`로 서버 프로세스를 spawn하고
  `await client.callTool(...)`로 비동기 호출 — 이벤트 루프가 돌아 stub 서버가 응답한다. 이 패턴은
  `execFileSync`의 동기 함정을 밟지 않는다.
- 일반 규칙: **CLI가 테스트 프로세스 안의 stub 서버에 접근해야 하면, CLI spawn은 비동기여야 한다.**
  외부 서버(실제 Ollama, 별도 프로세스 stub)에 접근할 때는 `execFileSync`도 무방 — 이벤트 루프가
  멈춰도 외부 서버는 독립적으로 응답한다.
- `verify:offline`의 CLI 테스트는 bookkeeping-only 마커(Ollama 호출 없음)를 쓰므로 `execFileSync`로
  안전 — stub 서버가 아예 필요 없다.
