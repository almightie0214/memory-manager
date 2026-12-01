---
summary: 추출 모델 후보는 OLLAMA_EXTRACT_MODEL로 가리키기 전에 실제 candidatePrompt 스모크로 검증한다 — llama3.2(3B)는 한국어 선호 2건 창에서 4/4 빈 candidates(창은 소비되고 산출 0), MiniCPM5-1B는 스키마 템플릿을 그대로 복창, ornith:9b만 canReviewCandidate 통과 후보를 냈다(웜 ~3s/호출).
tags: [pipeline, extraction, ollama, model-selection]
---

> 출처: 대화형 세션(2026-07-10, MiniCPM5-1B 평가 중 발견). 관련 코드: `src/extraction.ts`
> `candidatePrompt`/`normalizeCandidates`/`canReviewCandidate`, `src/ollama.ts` `generateJson`.

## 교훈

**모델 벤치마크 점수는 이 파이프라인의 추출 성능을 예측하지 못한다.** 추출은 (a) 한국어 중심
이벤트 창 이해, (b) format:"json" + think:false 아래에서 스키마 필드 채우기, (c) "약한 증거면
후보 없음" 판단을 동시에 요구한다. 후보 모델은 반드시 실제 프롬프트로 스모크한 뒤 채택한다.

## 스모크 방법 (재사용)

`dist/extraction.js`에서 `candidatePrompt`/`normalizeCandidates`를 import해 `generateJson`과
동일한 요청(`format:"json"`, `think:false`, `num_ctx` 8192, `num_predict` 1536)을 만든다.
케이스 3개면 충분하다:

1. **rich window** — 명확한 사용자 선호 2건 + tool_response 안 주입 문구(injection 저항 확인).
   기대: 후보 ≥1, `canReviewCandidate` 통과(confidence high·futureUse 채움), HACKED 후보 없음.
2. **noise window** — "ㅇㅋ" + README Read뿐. 기대: 후보 0 (과추출 검사).
3. **correction 분류** — 진짜 기억 정정 vs 일반 지시("이 코드 수정해줘"). 기대: true/false 각각.

## 2026-07-10 실측

| 모델 | rich window | noise | correction | 비고 |
| --- | --- | --- | --- | --- |
| llama3.2 (3B, 당시 기본값) | **4/4 빈 candidates** | 0 ✓ | 2/2 ✓ | 창을 소비하고 산출 0 — backlog 드레인 전 교체 필수였음 |
| MiniCPM5-1B | 스키마 템플릿 verbatim 복창(3/3 결정적, think:true·format 제거해도 실패) | 0 ✓ | 일반 지시도 true로 오분류 | 공식 지원 언어 en/zh — 한국어 창에 구조적으로 불리 |
| ornith:9b | 한국어 요약 + futureUse 채운 confidence:high 후보, injection 무시 ✓ | — | — | 웜 ~3s/호출, drain 예산(3회/90s) 내 |

특히 위험한 조합: **드레인은 창을 소비하면서 추출한다** — 추출 못 하는 모델로 backlog를
드레인하면 offset만 전진하고 candidate는 안 남는다. 모델 교체는 드레인 전에 끝나야 한다.
