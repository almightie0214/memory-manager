---
summary: The multi-Stop pending-echo rule (a resolved nonce with no echo file yet must NOT be consumed) only holds if readEchoFile distinguishes ENOENT→null from empty-file→[]; collapsing both to [] (readText's ENOENT→"" habit) silently deletes the context file of a nonce the worker hasn't echoed, dangling its pointer.
tags: [memory-pipeline, drain, r7-inband-echo, crash-safety]
---
# Pending-echo consumption needs a missing (null) vs empty ([]) distinction

> 출처: R7-T03 (설계 `docs/design/R7-inband-echo.md` §E2 nonce-first ladder + pending rule).
> 결론: `readEchoFile`은 파일 없음(null)과 빈 파일([])을 **구분**해야 multi-Stop pending 규칙이 산다.

## TL;DR

- §E2: resolved nonce인데 echo 파일이 **아직 없으면** 소비(credit+delete)하지 않고 pending으로 둔다
  — multi-Stop 하네스(Claude가 turn마다 Stop)는 worker가 echo하기 전에 같은 nonce를 여러 번 resolve한다.
- 이 규칙의 load-bearing 구현 디테일: `readEchoFile`이 **ENOENT → `null`**, **빈 파일 → `[]`**로
  갈라야 한다. 둘 다 `[]`로 뭉개면(store의 `readText`가 ENOENT를 `""`로 돌리는 습관 그대로) resolve된
  nonce가 "echo했는데 id 0개"로 오판되어 그 context 파일이 삭제된다 → 방금 worker에게 준 pointer가
  dangling.

## 본문

- `src/store.ts` `creditWindowEcho`: resolved set의 각 nonce에 `readEchoFile(nonce)` →
  `null`이면 `union`·`consumable` 양쪽에서 skip(pending 유지), `[]`(빈 파일)이면 소비 대상(worker가
  "다 했고 쓴 건 없음"을 선언한 것). 이 갈림은 오직 파일 **존재**로 판정하지 내용으로 하지 않는다.
- 그래서 `readEchoFile`은 기존 `readText`(ENOENT→`""`) 대신 `readFile`을 직접 try/catch해
  `error.code === "ENOENT"`에서 `null`을 돌린다. `parseEchoIds("")`는 `[]`라서, null 분기를 두지 않으면
  "없음"과 "빈 파일"이 똑같아진다 — 이게 함정.
- pending nonce의 `injectedMemoryIds`는 여전히 `evidence`에 들어간다. 그래서 **channel A**(Stop payload
  `usedMemoryIds` on `sessionOutcome:"success"`)는 file echo가 도착하기 전에도 정당하게 injected된 id를
  credit할 수 있다 — leak이 아니라 채널 독립성이다.
- veto는 예외다: `sessionOutcome:"error"`면 pending(파일 없음) context 파일까지 resolved set 전체를
  지운다 — §E2/§E3가 veto를 명시적 consume 트리거로 규정하고 blast radius는 resolved set으로 한정되기
  때문. pending 보존 규칙은 credit 경로에만 적용된다.
- 재-credit 안전성: credit-then-delete 후에도 `MemoryInjection` 이벤트는 로그에 남아 같은 세션의 다음
  Stop이 nonce를 다시 resolve하지만, 파일이 이미 지워졌으니 `readEchoFile`이 `null` → pending → 재credit
  없음. self-healing 유지(크래시 창 rare +1 ceiling은 [[drain-credit-side-effects-inherit-crash-window]]).
- 인접: orphan sweep이 왜 즉시 삭제가 아니라 TTL 게이트여야 하는지는
  [[echo-orphan-sweep-must-be-ttl-gated-not-immediate.md]] — 이 문서는 그와 직교하는 *credit 경로의
  소비 판정* 함정이다.
