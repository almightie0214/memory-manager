---
summary: A lock whose critical section spans slow work (LLM calls) needs a stale threshold above the max section duration AND an ownership-checked release — unlike a sub-ms lock, a live holder can legitimately be stolen from, and an unconditional rm on release then deletes the new holder's lock.
tags: [store, concurrency, locking]
---
# 오래 잡는 lock은 넉넉한 stale 임계 + 소유권 검증 release가 함께 필요하다

> 출처: R10-T03 (설계 `docs/design/R10-drain-load-control.md` §D3). 결론: `.drain.lock`처럼
> critical section이 LLM 호출을 포함하는 lock은 `.write.lock`(sub-ms)과 안전 논리가 다르다 —
> stale 임계를 라운드 최대 소요보다 크게 잡되, release도 "아직 내 것일 때만" 지워야 한다.

## TL;DR

`.write.lock`(withLock)의 stale-steal는 30s 하드코딩 + release는 무조건 `rm`이다. 안전한 이유는
locked section이 sub-ms 파일 IO뿐이라 30s 초과 = 홀더 사망뿐이기 때문이다(LLM 호출은 lock 밖).
**drain lock은 정반대다:** LLM 추출 호출이 lock 안에서 돈다. 그래서 두 가지가 동시에 필요하다.

1. **stale 임계 > 라운드 최대 소요.** budget × generate timeout(기본 3 × 60s = 180s)을 여유 있게
   덮도록 5분으로 잡는다. 그래야 *느리지만 살아있는* drainer의 lock을 stale로 오인해 뺏지 않는다.
2. **소유권 검증 release.** 그래도 config(`SELF_IMPROVE_DRAIN_BUDGET` × timeout)가 임계를 넘도록
   설정되면 살아있는 홀더가 steal당할 수 있다. 이때 원 홀더가 `finally`에서 lock dir을 **무조건**
   `rm`하면 방금 재획득한 *다른* drainer의 fresh lock을 지워 둘이 동시에 갈게 된다(D3 위반).
   release 전에 `meta.json`을 다시 읽어 자기 identity와 일치할 때만 지운다.

## 본문

- identity는 acquire 시 쓴 바이트(`{pid, createdAt}` 직렬화)를 그대로 잡아두고, release에서
  `readFile(metaPath) === identity`일 때만 `rm`한다. meta가 없거나(이미 steal됨) 달라졌으면 no-op.
- 이건 완전한 CAS가 아니다(read→rm 사이 microsecond TOCTOU 잔존). 하지만 경합 창을 *라운드 전체*
  에서 *파일 op 두 번*으로 줄인다 — withLock이 감수하는 best-effort steal race와 같은 크기다.
  잔존 double-extraction은 offset의 at-most-once 게이트가 흡수한다(재도출 = 이미 본 마커,
  conflict/validation 게이트가 걸러냄; `readPipelineState` 주석 참고).
- 형제 규칙: [[reads-inside-withlock-forbid-reentrant-writes]] — lock 재진입 금지. 여기 규칙은
  그 위에 "lock을 *오래* 잡으면 steal race가 이론이 아니라 config로 도달 가능해진다"를 더한다.
- 일반화: **critical section 길이 ~ lock 안전 설계.** sub-ms면 무조건 release로 충분, 초 단위면
  stale 임계와 owned-release를 라운드 길이에 맞춰 조정해야 한다. 미래에 또 다른 long-held lock을
  추가하면 이 두 축을 같이 점검한다.
