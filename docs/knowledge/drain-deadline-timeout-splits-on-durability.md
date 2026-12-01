---
summary: A drain deadline re-classifies an Ollama timeout by DURABILITY at the abort moment — mid-generate abort = checkpoint stays pending (window retried), post-candidate-persist abort = checkpoint advances with candidates deferred; the poison-timeout rule (advance) applies only when the deadline was NOT the limiter, keyed on cause.name==="TimeoutError" AND Date.now()>=deadlineAt.
tags: [memory-pipeline, drain, deadline, timeout, error-handling]
---
# Drain deadline: timeout 재분류는 durability 기준으로 갈린다

> 출처: R18-T04 (설계 `docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md`
> §T4/§P4). drain budget은 generate 횟수만 세고 후보당 embed(≤10×15s)는 무예산이라 extraction 1회가
> `.mcp.json` 120s tool timeout을 초과할 수 있다 — 그래서 MCP entry drain에 absolute deadline을 걸었다.

## TL;DR

- 기존 규칙 "timeout = poison(전진)"([[drain-offset-retryable-vs-poison]])은 **만성적으로 느린 모델**을
  전제로 한다. deadline을 위해 per-request timeout을 남은 창으로 **clamp**하면, deadline이 유발한
  abort가 그 poison 경로로 흘러 **창을 영구 유실**시킨다. 그래서 timeout을 둘로 가른다:
  `error.cause.name === "TimeoutError" && Date.now() >= deadlineAt` → deadline abort(보존),
  아니면 기존 poison(전진). 판별을 메시지 문자열이 아니라 cause 이름 + 시계로 한다.
- 같은 deadline이라도 **durability 시점**이 checkpoint 의미를 가른다:
  - **generate 중** — 아직 아무것도 durable하지 않다 → marker **pending 유지**(retry처럼 offset
    미전진), stopReason `"deadline"`. 다음 drain이 같은 evidence window를 재시도한다.
  - **candidates.jsonl append 후**(per-candidate embed/validation 중) — 후보는 이미 durable →
    marker **전진**(재추출 없음), 미검증 후보는 review queue에 남고 `deferredCandidates`로 보고.
- deadline stop은 `budgetExhausted`를 **강제로 false**로 둔다 — drainAll/process_pending 루프는
  budgetExhausted에만 반복하므로([[process-pending-loop-must-key-on-budget-not-pending]]) deadline
  라운드가 또 돌면 안 된다. 단 "budget 소진 + deadline 경과" 라운드는 drainAll 루프 쪽에서 한 번 더
  검사해 다음 라운드를 열지 않는다.
- timeout override는 **clamp 의미론**(`min(env 기본, override)`)이어야 한다 — deadline이 아직 멀 때
  override가 env/기본 상한을 **연장**해 느린 모델 bound를 약화시키면 안 된다(`src/ollama.ts`의
  embedText/generateJson 공통).

## 본문

- 경계 배치: MCP entry(start_task/finish_task/begin_turn의 drainPending, process_pending의
  drainAll)만 `deadlineAt`을 전달하고, `dist/drain.js` CLI는 전달하지 않아 full drain 의미를 유지한다.
  기본값 env `SELF_IMPROVE_DRAIN_DEADLINE_MS`(90s < 120s tool timeout, recall 여유 포함).
- retryable(연결 불가/404)은 deadline과 무관하게 기존 retryable 경로가 **우선**한다 — cause가
  TimeoutError가 아니므로 판별이 겹치지 않는다.
- deferred 후보의 exit은 manual review(listCandidates/acceptCandidate)다 — checkpoint가 전진했으므로
  어떤 자동 경로도 이들을 다시 validation하지 않는다. 수가 늘면 status/후속 drain에 자동 재검증
  훅이 업그레이드 경로.
