---
summary: The T2 local-only boundary in ollama.ts postJson runs BEFORE fetch, so any test that stubs global.fetch with a non-loopback fake host (e.g. "http://h") now throws the boundary error instead of reaching the stub — stub-fetch fixtures must use loopback fake hosts like "http://127.0.0.1:1".
tags: [T2, ollama, verify-scripts, fetch-stub]
---

# fetch 앞단 경계 검사는 가짜-host fetch stub 픽스처를 깨뜨린다

> 출처: R18-T02. `postJson`에 local-only 경계(`ollamaBoundaryError`)를 추가하자
> `global.fetch`를 stub한 R12-J1 오프라인 테스트가 실패했다 — 테스트 host가 `"http://h"`
> (non-loopback)여서 stub에 도달하기 전에 경계가 차단했다.

- **경계는 fetch 호출 이전에 평가된다.** stub이 네트워크를 안 타더라도 host 문자열이
  non-loopback이면 차단 대상이다 — 이것이 경계의 목적(어떤 코드 경로도 outbound 소켓을 열지
  못하게)이므로 테스트를 위해 경계에 구멍을 내지 않는다.
- **수정 방향은 픽스처다:** stub-fetch 테스트의 가짜 host는 `"http://127.0.0.1:1"`처럼
  loopback으로 쓴다. 실제 연결은 일어나지 않으니 behavior는 동일하다.
- 경계 차단 `OllamaError`는 **retryable=true**다 — drain이 config 실수 하나로 window를
  poison-advance해 영구 유실하지 않게 하기 위함이다([[drain-offset-retryable-vs-poison]]).
- opt-in은 `SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true`이며 `postJson`은 config가 아니라 env를
  직접 읽는다(호출자가 bare host 문자열만 넘기므로). env를 만지는 테스트는 원복을 잊지 말 것.
