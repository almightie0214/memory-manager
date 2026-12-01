---
summary: igor --max-steps N의 N번째 스텝은 "강제 마무리 턴"(도구 제거 + 예산소진 지시 주입 + 텍스트는 내지만 MaxStepsReached로 무조건 exit 1)이다 — 단일 Q→A 추출은 최소 --max-steps 2가 필요하고, 소비자는 exit code가 아니라 "text가 유효 JSON인가"로 성공을 판정해야 한다(salvage).
---

# igor --max-steps N: 마지막 스텝은 성공이어도 exit 1

## 증상

extractProvider=igor로 드레인하면 모든 추출이
`igor extraction failed: ❌ maximum step budget reached after 1 model turns; forced final answer and exiting`
로 실패하고, 각 실패가 poison-advance로 evidence window를 소실시키며 provider 쿼터만 소모한다
(2026-07-20 실측: 8 windows 소실).

## 근본 원인

igor의 스텝 예산 의미론 (igor-sir/src/index.ts, `budgetFinalizing = step === maxSteps`):

- **step === maxSteps인 턴은 정상 턴이 아니라 "강제 마무리 턴"이다** — 도구 목록을 비우고,
  마지막 user 메시지에 `MAX_STEPS_FINAL_INSTRUCTION`("예산이 소진됐다고 명시하고 최종 답을
  내라")을 덧붙인다.
- 그 턴의 텍스트는 **emit된 뒤** `done("max_steps")` → `throw MaxStepsReached` → **exit code 1**.
- 따라서 `--max-steps 1`이면 첫 턴이 곧 강제 마무리 턴: 프롬프트가 오염되고 exit는 항상 1 —
  모든 호출이 구조적으로 "실패"가 된다.

## 처방 (src/ollama.ts runIgor)

1. 단일 질문→답 호출은 `--max-steps 2`: 모델이 1스텝에 텍스트로 답하면(stop_reason ≠ tool_use)
   정상 완료 경로로 exit 0.
2. **salvage**: exit code/error 이벤트보다 "text가 유효 JSON으로 파싱되는가"를 먼저 본다.
   도구를 써버린 모델이 2스텝 강제 마무리로 exit 1이어도 JSON이 나왔으면 그게 답이다.

## 일반 교훈

에이전트 하네스를 "1턴 완성 API"로 재사용할 때는 exit code가 "작업 성공"이 아니라
"루프가 자연 종료됐는가"를 뜻할 수 있다. 성공 판정은 산출물(파싱 가능한 출력)로 하라.
