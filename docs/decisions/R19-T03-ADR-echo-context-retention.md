# 소비 완료 echo/context의 retention은 기존 lifecycle이 정본이다 — 별도 archive 메커니즘 금지

> 출처: R19-T03 (진단 `docs/reports/2026-07-11-r19-health.md` §3·§5.2, 원 설계
> `docs/design/R7-inband-echo.md` §E2/§E3). 상태: accepted.

## Context

R19 seed는 "소비 완료된 echo·context 파일을 `hook-events.archive.jsonl` 전례대로 archive/제거하는
retention 추가"를 예고했다. T01 진단이 전제를 뒤집었다: 소비 완료 파일은 **잔존하지 않는다** —
credit/veto 시점에 durable usage label append(`src/store.ts` `appendUsageLabels`, 삭제 **전**) →
`discardEchoFiles` 즉시 제거가 이미 "archive 후 제거" 회전 전례 그대로다. 잔존물(echo 59·context
986)은 전부 **미소비분**(pending 백로그 대기 또는 TTL sweep 대기)이고, 태스크 스스로 "미소비분은
GC 대상 아님"을 못 박았다.

## Decision

- **새 retention/GC 메커니즘을 추가하지 않는다.** 소비 완료분의 archive 정본은
  `usage-labels.jsonl`(`compactStore` (d)가 newest-cap으로 bound)이고, 제거 정본은 소비 시점
  inline `discardEchoFiles`다. echo/context 파일 내용의 별도 archive는 usage label과 중복이다.
- **미소비분은 계속 GC 대상이 아니다.** pending 규칙(echo 파일 없음 → 소비하지 않음)과 TTL sweep
  (mtime 게이트, 기본 7일)은 그대로 둔다 — 즉시 orphan 삭제로 바꾸는 것은 금지 방향
  ([[echo-orphan-sweep-must-be-ttl-gated-not-immediate]]).
- **재소비 이중 계상 없음은 회귀로 고정한다.** `scripts/verify.mjs` nonce-first step Scenario 4
  말미(R19-T03): 소비(GC) 완료된 nonce를 같은 세션의 후속 Stop이 재-resolve해도 usefulness가 1에
  머물고 usage label이 한 줄뿐임을 핀 — 파일-존재 소비 토큰 + `readEchoFile` ENOENT→null pending
  skip(T01 §3의 멱등성 메커니즘).

## Consequences

- 강제: echo/context 디렉터리 규모를 줄이려면 손잡이는 `SELF_IMPROVE_ECHO_TTL_MS` 하향 또는
  백로그 캐치업(소비 자체)이다 — 새 GC 경로가 아니다.
- 금지: 소비 완료분을 위한 병렬 echo-archive 파일 신설(usage label과 이중 정본이 되고, T01 §5.2가
  기각한 전제를 코드로 되살린다).
- 허용: TTL sweep이 미소비 echo를 지우며 usage-label 신호를 잃는 것은 수용된 한계 — 신호를
  지키는 올바른 수단은 TTL 도래 전 캐치업(T01 §5.2 순서 조건)이다.
