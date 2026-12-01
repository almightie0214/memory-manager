---
summary: plain relay Stop({task,result})만 content-free다 — recallPointer·usedMemoryIds·sessionId/session_id가 있으면 credit checkpoint이므로 source 억제하면 안 된다.
tags: [pipeline, drain, relay, checkpoints]
---

> 출처: 대화형 세션(모델 llama3.2→ornith:9b 교체 중 발견). 관련 코드: `src/checkpoints.ts`
> `detectCheckpoint`/`isRelayBookkeepingPayload`, `src/extraction.ts` `isBookkeepingOnlyWindow`,
> `src/store.ts` `drainPending`/`extractFromCheckpoint`(store.ts:1629), 검증 `scripts/verify-offline.mjs` A2-T03.

## 무엇이 문제였나

relay가 태스크마다 찍던 **plain** Stop 이벤트(`harness:"relay"`, payload
`{task, result, summary, sessionOutcome}`)가
전부 `hook_stop` 체크포인트가 되어 파이프라인에 쌓였다. 한 머신에서 7743 체크포인트 중 **6843개
(88%)가 relay bookkeeping**이었다. 이들은 추출 window가 항상 relay-only(Stop-only)라 아무 메모리도
못 만들고, drain은 각 체크포인트마다 **전체 이벤트 로그를 re-read**(`readWithArchive`)한 뒤 스킵하며
`candidate-errors.jsonl`에 durable append(~1건/초)한다. 그래서 backlog가 안 줄고 `err candidate`
카운터만 부풀었다.

## 왜 안전하게 버릴 수 있나 (echo credit 손실 없음)

당시의 plain relay Stop payload는 `sessionOutcome:"success"`를 **달고 오지만** `usedMemoryIds`가 없어
Channel A credit(`creditWindowEcho`)은 0이다. `recallPointer`/`sessionId`도 없어 rung1/rung2도
0이고, relay 스트림엔 `MemoryInjection`이 없어 rung3(temporal)도 0이다. 즉 추출도 credit도 veto도
전부 no-op이므로 checkpoint 자체가 순수 노이즈였다.

2026-07-27 이후 `isRelayBookkeepingPayload`는 문자열 `task`+`result`만으로 판정하지 않는다.
`recallPointer`·`usedMemoryIds`·`sessionId`·`session_id`는 credit-bearing이므로 checkpoint를
유지한다. Structured learning evidence는 relay Stop에 섞지 않고 MM의 standalone
`LearningEvidence` ingress로 분리한다.

## 고친 방식 (source 억제 + drain 가드 유지)

- **checkpoint 억제:** `detectCheckpoint`가 **plain** relay bookkeeping Stop이면 `undefined`를 반환해 **체크포인트를
  아예 안 만든다**. drain-time 스킵(`isBookkeepingOnlyWindow`)보다 나은 이유: per-checkpoint 전체-로그
  re-read와 durable error line을 아예 안 치른다.
- **raw event까지 억제(소스 절감):** `appendRawEvent`가 **plain** relay bookkeeping Stop이면 **아무것도 안
  쓴다**(event도 checkpoint도). 이 이벤트는 extraction window(harness 스코프 밖)·echo credit(injection/
  recall 키 없음)·correction scan 어디에도 증거가 아니라서, 로깅하면 hook-events.jsonl만 부풀린다.
  **유일한 reader였던 status CLI tail에서 relay Stop이 안 보이게 되는 게 trade-off**다(정확성 무관).
  다른 이벤트의 raw 로깅은 그대로다. credit-bearing Stop은 이 가드를 통과한다.
- **drain 가드는 남긴다(방어선):** `store.ts`의 `isBookkeepingOnlyWindow` 스킵은 **이전에 쌓인 legacy
  relay 체크포인트**(또는 appendRawEvent를 우회하는 경로)를 위해 유지한다 — dead code가 아니라 기존
  backlog 안전판이다. A2-T03가 두 층(source 억제 + legacy drain 가드)을 모두 검증한다.

## 운영: 이미 쌓인 대량 backlog를 비우는 법

1. **MCP `process_pending`으로는 못 비운다.** 큰 backlog를 한 호출로 훑다가 `.mcp.json`의
   `tool_timeout_sec`(120s)을 넘겨 harness가 세션을 죽이고, 죽은 MCP 서버가 `.drain.lock`(디렉터리+
   pid meta)을 **stale**로 남긴다. 재개 전 stale lock을 지워야 한다(코드의 pid/age 회수도 있음).
2. **독립 node 루프로 drain한다.** `new MemoryStore(loadConfig())` 후
   `for(;;){ s=await store.drainPending({waitForLock:true}); if(!s.budgetExhausted) break; }` — MCP tool
   타임아웃 밖이라 끝까지 돈다. **반드시 `OLLAMA_EXTRACT_MODEL`을 실제 설치 모델로** 주입한다(env
   unset이면 기본 `llama3.2`로 떨어져 모델 없으면 추출이 전부 실패).
3. **relay bookkeeping은 harness로 벌크 제거 가능.** `checkpoints.jsonl`에서 `harness==="relay"` 행만
   drop하면 window 재구성 없이 싸게 걸러진다(체크포인트에 `harness` 필드 존재). 단 **writer가
   멈춘 상태**에서 temp+rename 원자적 rewrite로만(락 잡고, 전/후 크기 비교로 concurrent append 가드) —
   relay가 살아서 append 중이면 유실된다(queue durability 불변).

## drainBudget의 실제 의미

`SELF_IMPROVE_DRAIN_BUDGET`(기본 3)은 "체크포인트 3개"가 아니라 **round당 실제 LLM 추출 3회**다.
LLM을 안 쓰는 전진(빈 window·Stop-only 스킵·echo-credit-only·no-hint)은 예산을 **안 깎는다**
(`store.ts` R10-D1, extractFromCheckpoint의 `extracted=true`는 generate 직전에만 선다). `process_pending`은
`budgetExhausted`가 참인 한 round를 반복하는 "drain-it-all 밸브"라 한 호출로 전체를 훑는다(위 타임아웃
주의). 암묵 drain(start_task/recall)은 예산 3으로 latency만 캡한다.
