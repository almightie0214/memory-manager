---
summary: Ollama thinking 모델은 num_predict 예산을 (버려지는) reasoning trace에 소진해 JSON response를 비운다 — generateJson이 think:false를 싣고, 미지원 모델은 400("does not support thinking")에서 think 없이 1회 재시도 후 (host,model)을 프로세스 skip set에 캐시한다.
tags: [ollama, generate-json, extraction]
---
# Ollama thinking 모델이 num_predict를 소진해 response를 비운다

> 출처: R12-T01 (설계 `docs/design/R12-extraction-think-off.md` §J1·§Origin — 이 트리에는 미존재, 태스크 프롬프트가 정본). 결론: `generateJson`이 `think:false`를 싣고, 미지원 모델은 fallback으로 흡수한다.

## TL;DR
`/api/generate`에 `num_predict`(RESPONSE_RESERVE=1536)를 걸어도, thinking 모델은 그 예산을
버려지는 reasoning trace에 먼저 써버려 최종 `response` 문자열이 비어 나온다. 그러면
`JSON.parse("")`가 던지고 추출이 "invalid JSON"으로 실패한다 (2026-07-04 실증 repro).
근본원인은 프롬프트/컨텍스트가 아니라 **thinking이 응답 예산을 먹는 것**이다.

## 본문
- **고침(root cause fix):** `generateJson`이 요청 body에 `think: false`를 싣는다. 이 한 필드가
  reasoning trace를 끄므로 `num_predict`가 온전히 JSON 응답에 쓰인다. RESPONSE_RESERVE는 손대지
  않는다 — 예산을 키우는 게 아니라 예산을 먹던 원인을 제거하는 것이다.
- **미지원 모델 흡수(fallback-not-probing):** thinking을 지원하지 않는 모델은 `think` 필드에
  HTTP 400 `"... does not support thinking"`로 거부한다. capability를 미리 probe하지 않고(라운드트립
  낭비), 거부를 받으면 `think` 없이 **1회 재시도**한 뒤 `(host, model)`을 프로세스 내 skip set에
  캐시해 이후 호출은 처음부터 필드를 생략한다. env knob은 두지 않는다.
- **투명성 불변:** 그 외 모든 에러(timeout·unreachable retryable·5xx·parse 실패)는 `OllamaError`로
  **불변 전파**한다. 재시도는 오직 "does not support thinking" 서명에만 붙는다. `retryable` 플래그도
  원본 그대로 보존된다(원 에러 객체를 rethrow).
- **동시성:** skip set은 advisory hint 캐시라 락이 없다. 미지원 모델에 동시 호출이 몰리면 race
  창 동안 각자 400→retry를 한 번씩 겪지만 `Set.add`는 idempotent라 곧 수렴한다.
- **검증:** `scripts/verify-offline.mjs`의 R12-J1 스텝이 `global.fetch`를 스텁해 4 시나리오를
  고정한다 — (1) think:false 기본 탑재, (2) 400→think 없이 1회 재시도 후 성공, (3) 같은
  (host,model) 캐시 후 probe 없이 필드 생략, (4) 그 외 에러 불변 전파+무재시도. 통합 스텁
  (`verify.mjs`)은 body 무관 200이라 `think:false` 추가는 하위호환.
