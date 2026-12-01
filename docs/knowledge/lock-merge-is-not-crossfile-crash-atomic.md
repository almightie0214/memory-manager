---
summary: Merging two separate-file appends into one withLock section stops concurrent interleave and saves a lock cycle, but does NOT make them crash-atomic — a process crash between the two appendFile calls still leaves the files diverged, so order them so the survivable file wins (event before its checkpoint marker).
tags: [store, concurrency, locking, crash-safety]
---
# 락 병합은 cross-file crash-atomicity가 아니다

> 출처: A7-T03 (audit finding "Event append and checkpoint append are two separate lock
> sections — a crash between them drops the Stop marker"). 결론: `withLock`은 mutual-exclusion
> mkdir 락이지 트랜잭션이 아니다 — 서로 다른 파일에 대한 두 append를 한 락으로 감싸도
> process crash window는 남는다.

## TL;DR

`appendRawEvent`가 hook-events.jsonl과 checkpoints.jsonl에 각각 append하던 두 `withLock` 섹션을
하나로 합쳤다. 이 병합이 **주는 것**: (1) 다른 프로세스가 두 append 사이에 끼어들지 못함
(interleave 차단), (2) 락 acquire/release 1회. 이 병합이 **주지 않는 것**: crash-atomicity.
두 write가 **서로 다른 파일**이라, 첫 appendFile이 반환된 뒤 둘째 appendFile 전에 프로세스가
죽으면 여전히 한 파일만 갱신된다. `withLock` = `mkdir` 기반 상호배제, ≠ 트랜잭션.

## 본문

- audit의 수정방향은 "withLock 하나로 합쳐 crash-atomic하게 한다"였지만, 두 파일에 대한 원자적
  커밋은 단일 mkdir 락으로 달성 불가하다. 진짜 필요하면 combined write 또는 temp+rename 트랜잭션이
  필요하고, 그건 이 트리비얼 스윕의 범위 밖 over-engineering이다.
- 대신 **crash window를 무해한 방향으로 정렬**한다: event를 먼저, checkpoint marker를 나중에.
  crash 시 최악은 marker만 유실이고, 그 반대(event 없는 marker)는 절대 안 생긴다. eventless
  window는 drain이 bookkeeping-only로 흡수하므로 반대 순서보다 안전하다.
- 일반 규칙: **여러 파일을 갱신하는 코드를 "한 락으로 감쌌으니 atomic"이라고 주석에 적지 마라.**
  락이 보장하는 것은 동시성 격리뿐이다. crash-atomicity가 필요하면 파일 하나로 합치거나
  temp+rename을 써야 하고, 못 쓰면 write 순서로 실패 모드를 무해하게 만든다.
- 관련: [[reads-inside-withlock-forbid-reentrant-writes]] (같은 `withLock`의 non-reentrant 성질).
