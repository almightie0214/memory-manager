# drain budget은 T4 deadline 창을 채우는 배치 크기다 (latency cap은 deadline이 담당)

> 출처: R19-T02 (진단 `docs/reports/2026-07-11-r19-health.md` §2.3·§2.4, 원 설계
> `docs/design/R10-drain-load-control.md` §D1, deadline `docs/plans/2026-07-10-001-…` §T4). 상태: accepted.

## Context

R10-D1의 `SELF_IMPROVE_DRAIN_BUDGET` 기본 3은 "tool 호출 지연 상한 = budget × generate timeout"을
budget이 담당하던 시절의 값이다. R18-T04가 MCP-entry drain에 absolute deadline
(`SELF_IMPROVE_DRAIN_DEADLINE_MS`, 기본 90s)을 걸면서 지연 상한의 담당자가 deadline으로 넘어갔는데,
budget 3은 그대로라 실측 ~10s/추출(T01 §2.3)에서 90s 창의 1/3만 쓰고 라운드를 끝냈다 — 트리거가
희소한 환경(T01 §2.3)에서 트리거당 처리량을 스스로 깎는 값이다.

## Decision

- **MCP-entry drain의 지연 상한은 deadline이 담당한다. budget은 트리거당 처리량(배치 크기)을
  담당하며, deadline 창을 채우도록 크기를 잡는다.** 기본값 8 ≈ 90s ÷ 실측 ~10s/추출.
- budget 인상은 drain lock에 안전하다: `DRAIN_LOCK_STALE_MS`(5분)가 덮어야 하는 것은 라운드
  전체(budget × timeout)가 아니라 **refresh() 사이 한 marker의 처리 시간**이다 — 추출마다
  `lock.refresh()`가 stale 타이머를 리셋한다(store.ts A2-T06).
- 무비용 전진(빈 window·coalesced marker·echo credit·non-hint 이벤트 스캔)은 계속 budget을
  소모하지 않는다. phase (b)의 무비용 이벤트 스캔은 budget 게이트 밖이다
  ([[drain-free-advances-must-not-require-budget]]).

## Consequences

- 강제: budget/deadline/모델 속도 중 하나를 바꾸는 태스크는 "budget ≈ deadline ÷ 추출 시간"
  정합을 함께 점검한다. deadline이 지연 상한이므로 budget 인상만으로 MCP tool timeout(120s)을
  뚫을 수 없다.
- 허용: 느린 모델로 교체 시 budget을 낮추는 대신 deadline이 알아서 라운드를 자른다(추출 도중
  durability 기준 재분류 — [[drain-deadline-timeout-splits-on-durability]]).
- 금지: budget을 다시 지연 상한 명목으로 줄이는 것(트리거 희소 환경에서 백로그 순증을 재발시킨다,
  T01 §2.3 수지). CLI(`dist/drain.js`)는 deadline 없이 완주하므로 budget은 라운드 굵기일 뿐이다.
