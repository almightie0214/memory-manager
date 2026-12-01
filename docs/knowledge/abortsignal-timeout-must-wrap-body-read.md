---
summary: fetch(url, {signal: AbortSignal.timeout(ms)}) also aborts a stalled response.json()/text() body read, but if the body read sits outside the try/catch that maps errors, the raw TimeoutError leaks unwrapped — bound the body read too so "timeouts surface as OllamaError" holds on the header-then-stall path.
tags: [ollama, fetch, timeout, error-handling]
---
# AbortSignal.timeout on fetch must also wrap the body read

> 출처: R3-T06 (설계 `docs/design/R3-memory-trust-durability.md` §S5). 결론: `AbortSignal.timeout`을 fetch에만 걸고 `response.json()`/`text()`를 error-mapping try/catch 밖에 두면, 서버가 헤더만 주고 body를 stall시키는 경로에서 raw `TimeoutError`가 wrapper(OllamaError)를 우회한다.

## TL;DR
`AbortSignal.timeout(ms)`가 abort하면 진행 중인 body read(`response.json()`)도 함께 취소되어 `TimeoutError`를 던진다. 그런데 그 body read가 timeout→OllamaError 매핑 catch **밖**에 있으면(예: `return response.json()`), header는 도착했지만 body가 지연되는 경로에서 raw `TimeoutError`가 그대로 새어나가 "timeout은 OllamaError로 surface"(S5) 불변이 깨진다.

## 본문
`src/ollama.ts`의 `postJson`은 fetch에만 `signal: AbortSignal.timeout(timeout)`을 걸고, non-streaming 응답의 `response.json()`은 catch 밖에서 반환했다. Ollama 응답은 보통 한 덩어리로 오므로 실무상 드물지만, 서버가 헤더만 flush하고 body를 멈추면 fetch는 이미 resolve된 뒤라 catch가 안 잡고, body read가 같은 signal로 abort되며 던지는 `TimeoutError`가 unwrapped로 호출자에 전파된다.

교훈: fetch에 timeout signal을 걸었으면 **body read도 같은 error-mapping 경계 안에 둔다**. `await response.json()`을 try로 감싸 `name === "TimeoutError"`면 OllamaError(timeout)로, 그 외 parse 실패면 OllamaError(unreadable body)로 매핑했다. 확인 방법: `npm run verify` — "ollama calls time out as OllamaError" 스텝이 응답하지 않는 서버 + 짧은 `OLLAMA_EMBED_TIMEOUT_MS`로 이 계약을 가드한다(현재 fixture는 header 전 stall이지만, body-stall도 같은 catch로 커버됨).
