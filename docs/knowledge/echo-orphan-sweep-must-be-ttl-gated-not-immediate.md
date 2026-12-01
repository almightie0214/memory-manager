---
summary: The context/echo orphan sweep must TTL-gate deletion by file mtime, not delete "no matching injection" files immediately — the E1 fail-open write→evidence ordering leaves a legitimate fresh context file with no evidence for a race window, and immediate orphan deletion would dangle the pointer the worker already received.
tags: [memory-pipeline, drain, r7-inband-echo, crash-safety]
---
# Echo/context orphan sweep must be TTL-gated, not immediate on "no matching injection"

> 출처: R7-T02 (설계 `docs/design/R7-inband-echo.md` §E2, §Acceptance). 결론: orphan sweep은
> 파일 mtime TTL로만 지운다 — "주입 evidence 없음"을 즉시 삭제 트리거로 쓰지 않는다.

## TL;DR

- §E2 문구는 "nonce가 known injection과 매칭 안 됨 **또는** TTL 초과 → drain에서 삭제"로 두 트리거를
  독립적으로 읽을 수 있다. 하지만 첫 트리거(즉시 orphan 삭제)는 **E1 fail-open ordering과 race**한다.
- E1 hook은 `writeContext`(lock 밖) → print pointer → `appendRawEvent(MemoryInjection)`(lock) 순서다.
  writeContext와 evidence append **사이**에 별도 프로세스(MCP 서버)의 drain이 끼면, context 파일은
  있는데 MemoryInjection evidence는 아직 없다 → "매칭되는 injection 없음"으로 오판.
- 즉시 삭제했다면: 방금 worker에게 프린트한 pointer가 가리키는 fresh context 파일을 지워 **dangling
  pointer**를 만든다. 삭제는 파괴적이라 안전성이 minimalism보다 우선.
- 그래서 `sweepEchoFiles`는 **mtime age > TTL** 하나로만 판단한다. orphan(evidence 실패)이든
  abandoned(닫는 Stop 미도래)든 TTL 지나면 함께 쓸린다. Acceptance가 보장하는 건 "TTL보다 **오래된**
  파일은 drain 후 없다"뿐이라 이 게이팅과 정합적이다(fresh 파일은 남아도 됨).
- credited/vetoed 파일은 window 닫힐 때 inline으로 이미 지워지므로 sweep 대상이 아니다. sweep은
  순수하게 "credit 경로를 못 탄 잔여물"만 처리한다.

## 본문

- `src/store.ts` `sweepEchoFiles`: `context/`·`echo/` 두 디렉터리를 readdir → 각 파일 `stat` →
  `Date.now() - mtimeMs > ttlMs`면 `rm(force)` + `candidate-errors.jsonl`에 `echo-orphan` 한 줄.
  best-effort(파일별 try/catch)라 concurrent credit-delete로 파일이 사라져도 에러 아님.
- TTL은 `config.echoTtlMs`(env `SELF_IMPROVE_ECHO_TTL_MS`, 기본 7일). 테스트는 `echoTtlMs:0` +
  `utimesSync`로 mtime을 과거로 밀어 즉시 쓸리게 한다(fresh 파일 spare는 default-TTL 시나리오로 커버).
- 관련: credit-then-delete의 crash 창(중복 +1)은 [[drain-credit-side-effects-inherit-crash-window]].
  이 문서는 그와 직교하는 *sweep 삭제 트리거* 판단이다.
