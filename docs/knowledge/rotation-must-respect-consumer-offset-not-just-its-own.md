---
summary: Log rotation gated on one drain offset can strip evidence out from under a different consumer keyed on another offset — checkpoint extraction reads its window from the live event log by time, so defer rotation while any checkpoint is pending.
tags: [memory-pipeline, drain, rotation, retention]
---
# Rotation은 자기 offset뿐 아니라 그 파일을 읽는 다른 소비자의 offset도 존중해야 한다

> 출처: R4-T08 (설계 `docs/design/R4-memory-pipeline-retrieval.md` §C4). 결론: `hook-events.jsonl`
> 회전 컷을 correction-scan offset(`eventOffset`)에만 clamp하면, 그 파일을 **시간 window로 live만
> 읽는** checkpoint 추출(`extractFromCheckpoint`)의 evidence를 회전으로 도려낼 수 있다.

## TL;DR

`hook-events.jsonl`은 소비자가 둘이다:
- **correction 스캔** — `eventOffset`으로 순방향 소비(index 기반).
- **checkpoint 추출** — `extractFromCheckpoint`가 offset이 아니라 **시간 window**(previous
  checkpoint < receivedAt ≤ checkpoint, 최근 50)로, 그것도 **live 파일만** 읽는다.

C4 회전을 `evCut = min(len-cap, eventOffset)`로만 clamp하면 correction offset은 존중하지만,
checkpoint 추출이 아직 소비하지 않은(=pending) checkpoint가 필요로 하는 **더 오래된 이벤트**를
archive로 옮겨 live에서 지운다. Ollama가 죽어 checkpoint가 pending일 때(같은 drain 안에서 phase (b)
correction 스캔은 Ollama 없이 `eventOffset`을 끝까지 밀어버린다) 특히 잘 터진다. 회복 후 추출이
돌면 window가 잘려 후보가 부분 evidence로 뽑히거나 통째로 드롭된다.

**고침: pending checkpoint(`checkpointOffset < checkpoints.length`)가 있으면 회전을 통째로 유예한다.**
pending은 retryable(Ollama 미기동)에서만 지속되는 transient이고(poison marker는 offset을 전진시켜
head-of-line block을 안 만든다 — [[drain-offset-retryable-vs-poison]]), 회복되면 회전이 재개된다.
retention은 best-effort이므로 backlog 동안 잠깐 cap을 넘겨 두는 게 evidence 유실보다 낫다.

## 본문

- **왜 "그냥 archive도 읽게" 하지 않았나:** `extractFromCheckpoint`를 archive+live 합쳐 읽게 만드는
  대안은 archive가 무한히 커지는데 checkpoint마다 전량 재읽기라 비용이 unbounded다. 유예는 O(1)
  가드 한 줄이고, 정상 경로(Ollama 살아 추출이 따라잡는 경우)엔 `checkpointOffset ===
  checkpoints.length`라 회전이 그대로 돈다.
- **caught-up이면 왜 안전한가:** cap개 최신 이벤트를 항상 남기므로, 미래에 도착할 checkpoint의
  window(그 이전 checkpoint 이후의 이벤트 = 로그의 최신 꼬리, ≤50개)는 남은 최신 cap 안에 든다.
  즉 "pending 아닐 때만 회전"이면 어떤 checkpoint window도 archive로 새지 않는다.
- **evidence resolvability(C4의 나머지 절):** 이미 후보로 기록된 evidence id는 `resolveEvidence`가
  live+archive를 함께 뒤져 회전 후에도 resolvable하다. 위 유예는 *아직 추출 안 된* checkpoint를
  보호하는, 그와 별개의 불변식이다.
- **crash 순서(부수):** archive append → 감산 offset persist → live 축소. persist와 축소 사이 crash는
  "full live + 작아진 offset" → 다음 drain이 이미 본 레코드를 **재처리**(at-most-once 게이트가 흡수)할
  뿐 unprocessed를 건너뛰지 않는다. archive append와 persist 사이 crash는 archive에 무해한 중복만
  남긴다(`resolveEvidence`는 id Map으로 dedup, checkpoint는 `.find` 최초매치).
