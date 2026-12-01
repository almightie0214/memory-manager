# Learning peer ingest는 bounded·time-authoritative commit boundary를 사용한다

> 출처: MMACP1-T01 ([actor-control learning peer plan](../plans/2026-07-27-001-actor-control-learning-peer-plan.md)). 상태: accepted.

## Context

인증되지 않은 bundle을 먼저 재귀 canonicalize하면 크기·깊이 제한 전에 CPU, heap, stack을 소모할 수
있다. 또한 connection/session/retention 검증과 실제 write 사이의 lock 대기, 또는 살아 있는 writer의
lock을 mtime만 보고 회수하는 동작은 receipt가 증명해야 할 시각·단일-writer 불변을 깨뜨린다.

## Decision

- Handshake MAC과 bundle canonical digest 전에 JSON-compatible value의 byte, depth, node, array
  bound를 반복형 preflight로 검사하며 accessor와 순환 참조를 거부한다.
- bounded preflight 직후 입력을 canonical JSON snapshot으로 복제하고, 그 snapshot만 인증·검증·
  영속화한다. caller가 await 경계에서 원본 객체를 바꿔도 인증 대상과 commit 대상은 변하지 않는다.
- durable bundle ID는 SHA-256, event ID는 SHA-256 또는 폐쇄 numeric marker, nonce는 UUIDv4만
  허용한다. 임의 문자열을 best-effort secret masking으로 안전하다고 간주하지 않는다.
- durable timestamp는 millisecond를 포함한 canonical UTC ISO-8601 문자열만 허용하고
  `Date#toISOString()` round-trip이 정확히 일치해야 한다.
- connection, handshake freshness, session, bundle retention은 write lock 안에서 state read와
  session/receipt commit 직전에 다시 검증한다.
- stale lock은 age만으로 회수하지 않는다. 기록된 owner PID가 살아 있거나 metadata를 읽을 수 없으면
  회수하지 않는다. 유효한 PID가 있고 그 process가 죽었음이 확인된 lock만 회수한다.

## Consequences

안전한 bounded preflight를 통과하지 못한 unauthenticated payload는 durable quarantine을 만들지 않는다.
권한·retention이 lock 대기 중 만료되면 receipt 없이 실패한다. PID 재사용이나 손상된 metadata로
stale lock 회수가 보수적으로 지연될 수 있지만, live writer 동시 진입보다 availability 저하를 우선한다.
