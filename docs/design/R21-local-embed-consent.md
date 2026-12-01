# R21 — consent-gated local in-process embedding (zero-config 배포 전제)

## Goal

배포판 사용자가 **아무 임베딩 설정 없이** MM을 설치해도: (1) 부팅·캡처는 그대로 되고,
(2) 임베딩 의존 기능을 쓰려 하면 "모든 기능을 쓰려면 로컬 임베딩 모델 다운로드가 필요하다"는
**명시 안내**를 받고, (3) **명시 동의했을 때에만** 모델을 자동 다운로드하며, (4) 다운로드 성공
시 **설정까지 자동으로** 기록되어 이후 zero-config로 풀기능이 돈다.

배경(2026-07-21 대화형 세션 확정): 임베딩 미설정 상태의 현재 동작은 hook 캡처=fail-open 정상,
drain=retryable pending 보존, MCP 도구(remember/recall/search)=호출마다 raw connection error.
아키텍처가 이미 "임베딩이 늦게 도착해도 소급 처리"라 이 마일스톤은 공급자 하나와 UX만 더한다.

## Design decisions

* **provider 값 `local`** — 기존 per-role provider 스위치(`settings.embedProvider` >
  `SELF_IMPROVE_EMBED_PROVIDER` > `ollama`)에 `local`을 추가한다. extract 롤은 불변
  (`local`은 embed 전용 — 추출 LLM in-process는 비목표).
* **라이브러리 `@huggingface/transformers`(transformers.js v3, ONNX)** — Node in-process,
  서버·데몬 없음. lazy dynamic import로 provider≠local일 때 로드 비용 0.
* **기본 모델 = nomic 계열 ONNX(quantized)** — 현행 Ollama 기본 `nomic-embed-text`와 같은
  계열(`nomic-ai/nomic-embed-text-v1.5`, q8 ~140MB)을 기본값으로 해 score 분포·threshold
  튜닝(minScore 0.25 등)의 이전 가능성을 지킨다. settings로 교체 가능.
* **다운로드는 setup 경로에서만** — 런타임 embed 호출은 캐시 미스 시 조용히 네트워크로 가지
  않고 명시 에러를 낸다(allowRemoteModels=false). 아웃바운드는 "동의된 setup 1회"로 한정 —
  T2 데이터 경계와 정합(모델 weights 수신만 있고 사용자 데이터 송신 없음, 이 사실을 안내문에
  명시).
* **모델 캐시는 dataDir 아래**(`<dataDir>/models`) — 스토어와 같은 소유권/백업 경계.
* **동의 = 명시 행위** — MCP는 `enable_local_embedding` 도구를 `consent: true` 인자 없이
  부르면 안내문만 반환(다운로드 없음), `consent: true`일 때만 다운로드. CLI는 안내 출력 후
  TTY 확인(비대화형은 `--yes`). 침묵 자동 다운로드는 금지.
* **hook 경로 ceiling(알려진 한계, v1 비수정)** — hook은 이벤트마다 새 프로세스라 local
  모델 로드가 hookBudgetMs(3s)와 race한다. 초과 시 기존 fail-open으로 주입만 조용히 생략 —
  캡처는 무영향. hook recall까지 원하는 사용자는 Ollama/openai provider를 쓴다(문서화).

## Requirements

### L1 — local embed provider

* `providerFor("embed") === "local"`이면 `embedText`가 in-process 임베딩을 쓴다: lazy
  싱글턴 pipeline(feature-extraction, mean pooling, normalize), 모델·캐시 경로는 config에서.
* 캐시에 모델이 없으면 다운로드하지 않고 actionable 에러(§L3 문구)를 던진다.
* `embeddingModel`/`embeddingVersion`은 local 모델 id 기준으로 기록된다(기존
  `embeddingVersionFor` 규칙 — 버전 범프에 따른 기존 스토어 재임베드는 기존 knowledge 레시피
  소관, 신규 설치는 무관).
* extract 롤·Ollama/openai embed 경로는 바이트 불변.

### L2 — consent + auto-config

* 공유 setup 함수 하나를 MCP 도구 `enable_local_embedding`과 CLI(`npm run setup:local-embed`,
  `dist/setup-local-embed.js`)가 함께 쓴다.
* 흐름: 안내(모델 id·다운로드 크기·저장 경로·"사용자 데이터는 나가지 않음") → 명시 동의
  (MCP: `consent: true` / CLI: TTY Y 또는 `--yes`) → 다운로드 → 스모크 임베드 1회(차원 검증)
  → `settings.json`에 `embedProvider: "local"` + `embedModel` 기록 → 결과 보고(경로·차원 포함).
* 동의 없는 호출은 안내문 반환/출력만 하고 아무것도 바꾸지 않는다. 다운로드/스모크 실패 시
  settings는 미기록(부분 설정 금지), 실패 사유는 그대로 보고.

### L3 — 미설정 UX

* embed 의존 MCP 도구(remember/record_failure/recall/search_lessons/self_reflect/begin_turn/
  start_task)가 embed 불가(연결 거부·local 캐시 부재)로 실패할 때, raw 에러 대신 "임베딩
  미설정 — `enable_local_embedding`(동의 필요) 또는 Ollama/openai 설정" 안내를 포함한
  에러를 반환한다.
* status 표면에 embed provider 상태(미설정/local-ready/ollama/openai)를 한 줄 노출한다.

### L4 — 문서 (docs only)

* README에 standalone zero-config 흐름(설치 → 첫 사용 → 동의 → 자동 설정)과 hook 경로
  ceiling·provider 선택 기준을 문서화한다.

## V (검증)

* 다운로드는 테스트에서 실행하지 않는다 — setup 함수는 downloader/pipeline factory를 주입
  가능하게 두고, offline 게이트는 fake로 라우팅·동의 게이트·settings 기록·부분 설정 금지·
  캐시-부재 에러를 단언한다. 실 다운로드 스모크는 수동 1회(커밋 메시지에 결과).
* 기존 verify/verify:offline green 유지. Ollama/openai 경로 회귀 없음.

## Acceptance

* 임베딩 설정이 전혀 없는 새 머신에서: MCP 도구 에러가 활성화 방법을 안내하고,
  `enable_local_embedding(consent: true)` 1회 후 remember→recall 라운드트립이 외부 프로세스
  없이 성공한다.
* 동의 없는 어떤 경로에서도 네트워크 다운로드가 발생하지 않는다.

## Scope boundaries

* 추출 LLM in-process화, 대시보드 setup 버튼, 기존 스토어 자동 재임베드, hook 경로 상주
  데몬은 비목표(각각 future trigger로만 언급).
