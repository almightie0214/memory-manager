---
summary: A shared drain budget must gate only CHARGEABLE advances — phase (b)'s free (non-hint) event scan required remaining > 0 just to enter its loop, so any standing checkpoint backlog that exhausted the budget in phase (a) froze eventOffset at head-of-line (7,212 pending events with zero inflow surge, R19 T01).
tags: [memory-pipeline, drain, budget, starvation]
---
# 공유 예산 게이트는 유료 전진만 걸어야 한다 — 무비용 스캔을 걸면 head-of-line 기아

> 출처: R19-T02 (진단 `docs/reports/2026-07-11-r19-health.md` §2.4). 수리: `src/store.ts` runDrain
> phase (b), 공유 술어 `isCorrectionHintEvent`(`src/extraction.ts`). 검증: `scripts/verify.mjs`
> "free (non-hint) event scans advance eventOffset without budget".

## 무엇이 문제였나

R10-D1의 예산 공유(phase (a) 추출 + phase (b) correction 스캔이 한 `remaining`을 씀)는 옳지만,
phase (b) 루프가 **진입 조건**에 `remaining > 0`을 요구했다. non-hint 이벤트는 예산을 안 깎는
무비용 전진인데도, phase (a)의 체크포인트 백로그가 매 drain 예산을 소진하는 한 phase (b)는 한 줄도
못 들어갔다 — eventOffset이 rotation 산물(5,000)에 **구조적으로 동결**되어 pending 7,212가 쌓였다.
유입은 평상 수준이었다: "pending 폭증"의 조성이 "유입 폭증"이 아니라 "커서 동결"일 수 있다.

## 수리 형태

- 루프 진입에서 `remaining > 0`을 제거하고, **유료 이벤트(correction-hint UserPromptSubmit)에서만**
  `remaining <= 0`이면 멈춘다. 멈춘 hint는 pending으로 남아(`evOffset < length`)
  `budgetExhausted`가 true를 유지하므로 drainAll이 다음 라운드를 연다 — 수렴 논증
  ([[process-pending-loop-must-key-on-budget-not-pending]])은 그대로 성립한다.
- "유료인가?"의 판별은 scanCorrection의 pre-LLM early-out과 **같은 술어를 공유**해야 한다
  (`isCorrectionHintEvent`) — 둘이 갈라지면 게이트가 generate를 놓치거나(예산 초과) 무비용 이벤트를
  막는다(기아 재발). deadline 검사(T4)는 무비용 스캔에도 그대로 적용된다 — 절대 시계는 예산과 별개다.

## 일반화

두 phase가 예산을 공유할 때 "예산은 루프 횟수가 아니라 **과금 이벤트 횟수**를 세는 것"이 불변이다.
과금 없는 전진을 예산 게이트 뒤에 두면, 앞 phase의 백로그가 뒤 phase의 커서를 영구히 굶긴다 —
백로그가 "완전히 비는 라운드"가 나와야만 커서가 움직이는 구조는 정상 부하에서 영원히 안 온다.
