# Raw evidence의 turn-level durability: checkpoint-boundary fsync 채택

> 출처: R18-T07 (설계 docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T7 · §11 Q5 · §P8). 상태: accepted.

## Context

`Overview.md`는 raw event를 evidence source of truth로 선언하지만, `appendRawEvent`의
event/checkpoint append는 fsync 없는 `appendFile`이었다(§P8) — process crash와 torn rewrite에는
강하지만, OS cache flush 전 power loss에서는 마지막 turn의 event나 checkpoint marker가 유실될 수
있었다. per-event fsync는 hook latency(T3 예산: `hookBudgetMs` 기본 3000ms) 때문에 기각된 상태였고,
Q5는 "checkpoint boundary에서만 flush"의 비용을 **측정 후 결정**하기로 했다.

측정 (2026-07-10, 실 dataDir와 같은 드라이브의 NVMe, Windows 11, n=300 × 2회 재현):

| 경로 | p50 | p95 | max |
| --- | --- | --- | --- |
| 현행 plain append (event+marker) | 0.8ms | 1.0ms | 1.3ms |
| fsync append (event+marker) | 8.1ms | 11.4ms | 21.3ms |

추가 비용 ≈ p95 +10ms — hook 예산 3000ms의 0.4%, threshold(50ms p95)에 크게 못 미친다.

## Decision

**checkpoint-boundary flush를 채택한다.** 계약:

1. **checkpoint marker가 durable하면 그 window의 모든 선행 event도 durable하다 — power loss까지.**
   checkpoint를 만드는 append(`hook_stop`/`hook_precompact`/`design_decision_evidence`)는 같은 lock
   section에서 event 파일을 fsync append(`appendLineSynced`)한 **뒤** marker를 fsync append한다.
   fsync는 per-file이므로 event 파일 fsync가 그 이전의 buffered plain append 전부를 함께 flush한다.
2. `finish_task`의 `explicit_finish_task` marker도 checkpoint boundary다: marker fsync 전에 event
   파일을 flush한다(`syncFileIfExists` — 파일이 없으면 no-op, 생성하지 않는다).
3. **non-checkpoint event는 현행 plain `appendFile`을 유지한다.** per-event fsync는 계속 기각
   (per-event +8ms p50; checkpoint당 1회 flush로 같은 보장을 얻는다).
4. **보장 범위:** checkpoint boundary 이후의 durability는 power-loss까지. **마지막 미완료 turn**
   (마지막 checkpoint 이후의 plain append)은 process-crash까지만 보장되고 power loss에서 유실될 수
   있다 — 이것이 남는 ceiling이며 의도된 것이다(유실 window = 진행 중이던 turn 하나).
5. fsync 순서(event → marker)와 plain-path 유지 여부는 `scripts/verify-offline.mjs`의
   R18-T07 step이 고정한다.

## Consequences

- 강제: checkpoint marker append 경로를 새로 만들면 marker fsync 전에 event 파일 flush를 붙여야
  한다(현재 두 곳: `appendRawEvent`, `finishTask`).
- 허용: raw event의 비-checkpoint append 경로는 성능을 위해 unsynced로 남는다. `Overview.md`의
  "evidence first"는 이 계약(checkpoint-granularity power-loss durability)으로 읽는다.
- 금지: 이 flush를 latency를 이유로 제거하는 것 — 제거하려면 이 ADR을 supersede하고 재측정해야 한다.
- 관련: docs/knowledge/jsonl-append-simplification-must-keep-fsync-and-sidecar-rebuild.md
  (정본 store의 fsync 계약), A7-T03 단일 lock section(event-first ordering).
