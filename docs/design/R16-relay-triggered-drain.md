# R16 — relay-triggered drain (sanctioned CLI 진입점)

이 문서는 파이프라인 배수(drain)를 **relay가 트리거**할 수 있게 하는 sanctioned CLI 진입점을 정의한다.
relay가 큐(`docs/handoff/TASKS.md`)에서 §id를 가리키는 태스크 라인을 읽어 worker에 주입한다 — **§ id는
안정적으로 유지한다**.

## 배경 — 왜 필요한가

메모리 파이프라인은 "다음 MCP tool 호출 때 lazy하게 배수한다"(`drainPending`은 `start_task`/
`finish_task`/`recall`/`begin_turn`/`process_pending` 핸들러에서만 돈다, `src/index.ts`). 이 전제는
**메모리 MCP를 문 세션이 그 tool을 부른다**는 것에 의존한다.

auto-relay 셋업에서는 이 전제가 깨진다:

* relay가 worker(console claude)에 주입하는 `--mcp-config`는 relay 자체 상태 서버(`--mcp-serve`)와
  permission MCP뿐 — `self-improvement-memory` MCP는 없다. 그래서 worker는 배수 tool을 **부를 수
  없다**.
* hook(`node dist/hook.js`)은 이벤트를 **append만** 한다. 배수는 hook latency를 평평하게 유지하려고
  일부러 MCP tool로 미뤄져 있다(`store.ts` appendRawEvent 주석 P6).

결과: **이 셋업에는 자동 배수 트리거가 없다.** 이벤트만 무한정 쌓이고(관측: checkpoint backlog 7000+),
추출은 사람이 수동으로 배수를 부를 때만 돈다. relay는 큐·git·핸드오프를 소유한 **영속 control plane**이고
매 worker 세션 뒤 자연스러운 트리거 지점을 가지므로, 배수는 **relay가 트리거**하는 것이 옳다 — worker에
메모리 MCP를 물리는 것보다 계약 경계에 맞는다(worker는 순수 worker로 유지).

relay는 토큰0 Rust 도구라 MCP를 말하기 어렵지만, 이미 `node <plugin>/dist/hook.js …`로 hook을 부른다.
같은 방식으로 부를 **CLI 배수 커맨드**가 하나 있으면 된다.

## Scope

* **In:** `npm run drain` / `node dist/drain.js` sanctioned CLI 진입점. pending 파이프라인을 완주까지
  배수하고 요약을 stdout에 낸다. 기존 `process_pending`의 배수 루프를 공유 seam으로 추출해 재사용한다.
* **Out(별도 마일스톤):** relay가 이 커맨드를 매 세션/wave 뒤 실제로 호출하도록 배선하는 것은
  **auto-relay 레포**의 변경이다(auto-relay 파이프라인의 후속 마일스톤). 본 마일스톤은 relay가 부를
  **커맨드를 제공**할 뿐이다.
* **Non-goal:** 모델 품질(예: ornith:9b가 구조화 JSON에서 종종 invalid JSON을 뱉는 문제)은 이
  마일스톤 밖이다 — 모델 선택은 로컬 env/설치본 config로 관리한다.

## Requirements

### S1 — `drain` CLI 진입점

* `src/drain.ts` → `dist/drain.js`, `package.json`에 `"drain": "node dist/drain.js"`.
* pending 파이프라인을 **완주까지** 배수한다: `process_pending`과 동일하게 `budgetExhausted`인 한
  round를 반복하고, 그 외 사유(빈 큐 / retryable Ollama outage / lock-held)로 멈추면 종료한다.
* 완주 요약을 stdout에 낸다: `checkpoints advanced (coalesced)`, `extractions`, `failures`,
  `rounds`, `stopReason`(+ lastError). `process_pending`의 사용자 가시 리포트와 동일한 정보.
* **exit code:** clean drain(빈 큐 도달) = 0. fatal 에러 = 비0. retryable outage/lock-held는 정상
  종료(0) — 다음 트리거가 재시도하므로 relay 루프를 깨지 않는다.

### S2 — 기존 배수 머신 재사용 (새 배수 로직 금지)

* CLI는 `drainPending`을 감싸는 얇은 래퍼다. 새 offset/lock/rotation 로직을 만들지 않는다 —
  idempotent 전진, crash-safe offset, cross-process drain lock은 전부 기존 `store.drainPending`이
  이미 보장한다.
* 락 경합: `waitForLock`으로 호출해 다른 프로세스가 순간적으로 락을 쥐어도 실제로 배수한다
  (`process_pending`과 동일; 락은 pid/age stale-steal이 있으므로 bounded).

### S3 — 배수 루프를 공유 seam으로 추출 (중복 금지)

* `process_pending`의 `for(;;)` 루프(`src/index.ts`)를 `MemoryStore.drainAll()`(또는 동급 공유
  함수)로 추출한다. `process_pending` 핸들러와 `dist/drain.js`가 **같은 함수**를 부른다 — 루프 로직을
  복붙하지 않는다.
* `drainAll()`은 aggregate 요약(위 S1 필드)을 반환한다. MCP 리포트 문자열과 CLI stdout이 같은
  구조에서 렌더된다.

## Design decisions

* **CLI over MCP.** relay(토큰0)는 MCP를 말하기 어렵고 이미 `node …/dist/hook.js`로 hook을 부른다.
  CLI 배수 커맨드는 relay가 같은 메커니즘으로 부를 수 있는 최소 표면이다. MCP `process_pending`은
  대화형 세션용으로 그대로 남는다(둘 다 `drainAll` 공유).
* **env-less 모델 해석 = hook과 일치.** CLI는 hook과 마찬가지로 env를 굽지 않고 `loadConfig`로
  `OLLAMA_EXTRACT_MODEL`(ambient/persistent User env)을 해석한다. 그래서 hook과 CLI가 **같은
  모델**로 수렴한다 — 설치본 `.mcp.json`에 구운 값과 갈리지 않는다(installer의 hookSplitRiskVars 경고가
  가리키는 그 단일 소스: persistent user env). relay가 원하면 env를 명시로 넘겨도 된다.
* **배수는 여전히 hook에 넣지 않는다.** hook latency 평탄성(기존 불변)을 지킨다. 자동 배수의 sanctioned
  경로는 hook이 아니라 **relay 트리거**다.
* **경계 재확인.** worker는 순수 worker로 유지한다(메모리 MCP 미부착). 배수 트리거는 control plane
  (relay) 책임 — AGENTS.md 책임 분리표와 정합.

## V — 검증

* **verify:offline.** 시드한 **bookkeeping-only 체크포인트**(Ollama 불필요, 스킵 전진)로 `drainAll`이
  완주해 offset이 끝까지 전진하고 요약이 정확한지 검증한다. CLI 진입이 `loadConfig→store→drainAll`을
  올바로 배선하는지 확인(실추출은 integration).
* **verify.** Ollama 통합 레인에서 실제 내용 있는 window를 CLI가 배수해 candidate를 생성하는지 확인
  (기존 drain 통합 테스트 재사용/확장).
* **회귀:** `process_pending`이 `drainAll` 추출 후에도 동일 리포트·동일 동작을 유지한다(리포트 문자열
  byte 동일까진 아니어도, checkpoints/extractions/failures/rounds/stopReason 계상 동일).

## Acceptance

* `npm run drain`이 pending을 완주까지 배수하고 요약을 낸다. 빈 큐면 즉시 0으로 종료.
* `process_pending`과 CLI가 `drainAll` 공유 — 배수 루프 코드가 한 곳에만 존재.
* env-less 모델 해석으로 hook과 동일 모델 사용.
* 기존 offset/lock/crash-safety 불변 무약화(새 배수 로직 없음).
