---
summary: Same-(harness,cwd) stream scoping is not just a coalescing predicate — the merged-extraction window lower bound, the temporal echo (rung-3) lower bound, and cwd-less project attribution each independently default to the GLOBAL previous checkpoint/last event, so under interleaved streams they silently lose (t1,t2] events, drop honest keyless echo credit, and mis-attribute projects; fix all three back-scans/derivations to the same stream at once.
tags: [memory-pipeline, drain, echo-credit, cross-project]
---
# Window lower bounds (and project attribution) must be same-stream, not global-previous

> 출처: A3-T01 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A3). 결론: stream=(harness,cwd)
> 경계는 coalescing 판정([[stream-coalescing-must-require-defined-identity]])뿐 아니라 창 하한·귀속
> **세 곳 모두**에 걸린다 — 하나만 고치면 나머지가 같은 클래스 버그로 남는다.

## TL;DR

세 발현이 같은 뿌리(global previous를 하한/귀속으로 씀)를 공유한다:

1. **병합 추출 창 하한** (`runDrain` coalescing 루프). `checkpoints[cpOffset-1]`(global 직전)을
   `extractFromCheckpoint`의 lower bound로 넘기면, 병렬 wave로 스트림이 섞였을 때 그게 *다른*
   스트림의 (더 최근) checkpoint일 수 있어 `(t1,t2]` 이벤트가 창에서 빠져 조용히 유실된다(R10 D2).
   → run 시작 marker의 harness+cwd로 `cpOffset-1`부터 역스캔해 같은 스트림 직전 checkpoint를 하한으로.
2. **temporal echo 하한** (`resolveInjectionSet` rung 3). `reason === "hook_stop"`만 보고 직전 Stop을
   하한으로 쓰면, 같은 dataDir을 공유하는 다른 하네스(codex+claude)의 Stop이 끼어들어 하한을 밀고,
   그 사이의 정직한 keyless echo가 영영 크레딧 안 된다(R6). → 같은 harness+cwd hook_stop까지 역스캔.
3. **cwd-less project 귀속** (`extractFromCheckpoint`). cwd 없는 checkpoint는 unscoped time-window로
   추출되므로 창에 여러 cwd가 섞일 수 있는데 `window.at(-1)?.cwd`로 project를 정하면 오귀속된다(F1).
   → 모든 kept 이벤트가 한 defined cwd를 공유할 때만 채택, 아니면 `unknown-project`(`windowProjectCwd`).

**공통 규칙:** fallback은 bounded여야 한다 — 같은 스트림 직전 marker가 없으면 global previous로
떨어지되 **unbounded로 열지 않는다**(rotated 히스토리 재추출 방지). identity 없는 marker는 필터를
안 걸어 현행(global previous) 유지 — echo predicate가 `if (checkpoint.harness && ...)`로 이미 그렇게 한다.

## 본문

- **offline 관찰 기법(핵심).** `verify-offline.mjs`는 Ollama가 없어 candidate 생성으로는 창 경계를
  검증 못 한다. 대신 **poison advance vs retryable break로 offset 차이**를 관찰한다: 창이 비면
  `checkpoint.cwd` 있는 marker는 `scoping-empty`로 poison-advance(offset 전진), 창이 차면 Ollama
  불통으로 retryable break(offset 정지). 그래서 "버그면 marker가 scoping-empty로 넘어가고 offset이
  더 크다 / 수정이면 same-stream 이벤트를 창에 넣어 추출 시도 → offset 정지"로 실패 테스트를 짠다.
  #2 echo 하한은 payloadEcho 채널(`usedMemoryIds`+`sessionOutcome:"success"`)을 쓰면 echo 파일 없이도
  `markSuccessfulUse`의 usefulness +1 여부로 관찰된다. #3은 `windowProjectCwd`를 export해 순수 단위로.
- **왜 세 곳을 한 태스크로.** 셋 다 "stream 경계를 하한/귀속에 반영" 이라는 한 원칙의 발현이라,
  하나만 고치면 리뷰어·다음 세션이 나머지를 "이미 고쳐진 패턴"으로 착각하기 쉽다. 같은 diff에서
  전부 닫는다.
