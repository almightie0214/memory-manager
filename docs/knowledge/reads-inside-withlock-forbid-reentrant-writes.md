---
summary: MemoryStore.withLock is a non-reentrant mkdir lock and reads (list/listSessions/parseLines) run inside it — so any write a read triggers (e.g. corrupt-line quarantine) must stay lock-free or it self-deadlocks.
tags: [store, concurrency, locking]
---
# reads가 withLock 안에서 돌므로 read가 유발하는 write는 lock-free여야 한다

> 출처: R3-T04 (설계 `docs/design/R3-memory-trust-durability.md` §S2·S3). 결론: read 경로가
> 부수적으로 write(quarantine append)를 하면 그 write는 절대 `withLock`을 다시 잡으면 안 된다.

## TL;DR

`MemoryStore.withLock`은 `mkdir(lockPath)`(EEXIST 폴링) 기반의 **재진입 불가(non-reentrant)** 락이다.
`appendMemory`/`rewriteMemories` 등 write 경로는 락 안에서 `await this.list()`(=read)를 호출한다.
따라서 read(`list`/`listSessions`/`parseLines`)가 유발하는 쓰기 — S2의 `corrupt-lines.jsonl`
quarantine append — 를 `withLock`으로 감싸면 **자기 자신과 데드락**한다(같은 락을 두 번 잡으려다 100회
폴링 후 타임아웃).

## 본문

- S3는 "read-modify-write는 withLock 안, plain read는 lock-free"라고 규정한다. quarantine은
  형식상 write지만 **read 경로에서 발생**하므로 lock-free 규칙 쪽에 속한다.
- 그래서 `parseLines`의 quarantine `appendFile`은 의도적으로 락 없이 실행한다. append는 예외적
  (corrupt line이 있을 때만)이고, 동시 프로세스가 같은 corrupt line을 이중 append해도 무해하다
  (진단 로그일 뿐, 데이터 손실 아님). dedup은 이미 quarantine된 raw line과 비교해 로그 bloat만 막는다.
- 일반 규칙: **read 함수가 부수효과로 store 파일에 쓰면, 그 쓰기는 lock-free이거나, read 자체가
  절대 락 안에서 호출되지 않음을 증명해야 한다.** 후자는 이 코드베이스에서 성립하지 않는다
  (`appendMemory`가 반례). 미래에 락을 재진입 가능하게 바꾸지 않는 한 이 제약은 유지된다.
