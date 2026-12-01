# Learning peer receipt, extraction, recall은 서로 다른 bounded lifecycle을 사용한다

> 출처: 2026-07-29 learning-peer review. 상태: accepted.

## Context

`ingest`가 extractor를 global write lock 안에서 await하면 LLM latency가 producer receipt와 모든
handshake/lifecycle mutation을 막는다. 반대로 receipt 뒤 extraction을 단순 fire-and-forget으로
분리하면 process crash가 lesson extraction을 유실하거나 여러 process가 같은 bundle을 중복 추출한다.
Recall snapshot과 attribution lineage도 별도 cardinality/retention 정책이 없으면 aggregate state
quota를 정상 트래픽만으로 소진한다.

## Decision

- Receipt는 validated bundle, dedup record와 optional `extractionJobs`의 durable commit까지만
  증명한다. Extractor 결과는 receipt commit 뒤 write lock 밖에서 계산한다.
- `extractionJobs`는 `pending | running` durable lease로 claim한다. 동일 process는 in-flight run을
  합치고, crash 뒤 lease가 만료된 `running` job만 다른 process가 reclaim한다. 결과 commit은
  `claimId`가 일치할 때만 허용한다.
- Process별 extractor 동시성은 기본 1, hard maximum 32로 제한한다. 각 호출은 lease보다 짧은
  timeout(기본 2분)과 `AbortSignal`을 받고, timeout·결과 quota 초과는 job을 제거한 bounded
  failure로 terminalize한다. Abort를 무시한 raw invocation은 실제 settle할 때까지 concurrency
  slot을 계속 점유해 timeout 반복이 물리 실행 수를 다시 늘리지 못하게 한다. Extractor가
  capability/benchmark gate를 통과하지 못한 process는 pending job을 claim하지 않는다.
- Lifecycle request는 현재 실행 중이거나 직접 고른 extraction batch 하나까지만 기다린다. 남은
  backlog는 background pump가 이어서 처리하므로 local read가 전체 backlog latency를 떠안지 않는다.
- State version 6은 version 5 이하를 fail-closed validator로 읽고, 기존 completed record에
  extraction job을 소급 생성하지 않는다.
- Promoted recall v1은 stable lesson ID 순서의 complete set만 snapshot화한다. Eligible lesson이
  configured limit(기본 20, hard maximum 1,000)을 넘으면 silently truncate하지 않고 명시적으로
  거절한다. Bounded top-K/query-aware selection은 truncation metadata를 인증하는 새 wire revision과
  producer coordination이 생길 때만 도입한다.
- Snapshot expiry는 새 echo/capsule 생성만 막는다. Expiry 뒤 configurable attribution retention
  window(기본 90일) 동안 snapshot, echo, rivalry capsule을 함께 보존하고, window가 끝나면 이 세
  collection을 lineage group 단위로 함께 compact한다.
- Active retention window도 snapshot 기본 100개, attribution record 기본 1,000개와 attribution
  canonical bytes 기본 4 MiB의 독립 quota로 제한한다. Byte quota는 전체 state limit의 절반보다
  커질 수 없어서 aggregate state-byte quota가 unrelated ingest까지 막기 전에 attribution write를
  명시적으로 거절한다.

## Consequences

Producer outbox advancement는 LLM availability와 분리된다. Operator lesson reads는 최대 한
extraction batch 뒤 현재까지 materialize된 state를 보며, restart 뒤 pending/stale job을
demand-driven으로 drain한다. Recall v1은 query score와 truncation metadata가 없으므로
complete-or-error만 제공한다. Bounded 또는 query-aware ranking을 도입하려면 별도 wire revision과
evaluation gate가 필요하다.
