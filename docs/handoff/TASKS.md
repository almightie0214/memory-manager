# TASKS — 작업 큐

> relay가 이 큐의 **첫 미완료 `- [ ]`**를 골라 worker 세션에 프롬프트로 주입한다. 완료는 relay가
> `- [x]`로 전진한다. 세션은 이 파일을 **읽지도 쓰지도 않는다** — decompose처럼 큐를 늘리는 게
> 산출물인 태스크만 예외로 새 `- [ ]` 항목을 append한다(자기 자신을 `[x]`하지는 않는다).

<!-- 시작 방법:
     1. docs/design/<MILESTONE>.md 에 설계를 쓴다(무엇을·왜·범위·수용 기준).
     2. 아래에 마일스톤 헤더를 둔다:  ### M1 — <제목>
     3. 그 아래 첫 태스크를 decompose 태스크로 둔다(예시 — 실제로 쓸 땐 주석 밖에 백틱 없이):
        `- [ ] M1-T01 — [<MILESTONE>.md](../design/<MILESTONE>.md)를 읽고 순서 있는 build 태스크로 쪼개 이 헤더 아래에 append한다.`
     형식: `- [ ] <id> — <무엇을 만드는지>` (id는 `M<n>-T<nn>`). 완료는 `- [x]`. -->

### R1 — 프로젝트 전체 개선 리뷰

- [x] R1-T01 — label: 설계서·문서·코드·테스트·relay 계약 전반을 읽고 `docs/reviews/project-wide-improvement-review.md`에 개선 후보를 우선순위별로 정리한다. 포인터: `README.md`, `AGENTS.md`, `docs/`, `src/`, `hooks/`, `scripts/`, `package.json`. 핵심: correctness, safety, simplicity, docs drift, test gaps, operability 관점에서 "더 개선할 점은 없는지" 찾는다. {solo}
- [x] R1-T03 — label: hook 자동저장을 lifecycle·명시 실패 기록만 담당하도록 줄이고 durable memory 저장 판단은 LLM의 명시적 `remember` 호출로 넘긴다. 포인터: `src/hook.ts`, `scripts/verify.mjs`, `README.md`, `hooks/README.md`. 핵심: `UserPromptSubmit` 자동 `remember`와 `SessionStart` memory 생성을 제거하고 raw log·`startTask`·`finishTask`·명시 실패 기록만 남긴다. {solo}
- [x] R1-T02 — label: `docs/reviews/project-wide-improvement-review.md` 내용을 현재 코드 기준으로 재확인하고 필요한 수정만 반영한다. 포인터: `docs/reviews/project-wide-improvement-review.md`, `src/`, `scripts/`, `README.md`, `hooks/README.md`. 핵심: 각 finding의 근거·우선순위·small fix가 실제 코드와 맞는지 검증한다. {solo}

### R2 — 체크포인트 기반 memory pipeline

- [x] R2-T01 — label: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md`를 읽고 순서 있는 build 태스크로 쪼개 이 헤더 아래에 append한다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md`. 핵심: raw event log, checkpoint detector, local LLM candidate extraction, scoring, registry states, injection boundary를 분리한다. {solo}
- [x] R2-T02 — label: append-only raw event log를 store API로 정리하고 hook 이벤트 저장이 durable memory 생성을 우회하게 한다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` §Requirements R1-R3, AE1. 핵심: raw events are evidence, not memories. {solo}
- [x] R2-T03 — label: `Stop`, `PreCompact`, explicit `finish_task`, design-decision evidence의 최소 checkpoint detector를 추가한다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` §Requirements R4, §Outstanding Questions. 핵심: first checkpoint set을 코드에 고정한다. {solo}
- [x] R2-T04 — label: checkpoint window에서 local LLM으로 memory candidate를 추출하고 evidence metadata를 저장한다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` §Requirements R5-R7, §Key Flows F1. 핵심: candidate before memory. {solo}
- [x] R2-T05 — label: candidate scoring과 conservative promotion gate를 구현해 약한 evidence 또는 conflict는 `pending`에 남긴다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` §Requirements R6-R9, AE2. 핵심: promotion requires evidence, future use, stability, confidence, non-ephemeral content, no conflict. {solo}
- [x] R2-T06 — label: registry record에 `promoted`, `pending`, `archived`, `rejected` states를 적용하고 inspect 가능한 candidate listing을 노출한다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` §Requirements R7-R10, §Scope Boundaries. 핵심: pending records are reviewable without UI. {solo}
- [x] R2-T07 — label: correction hints를 recent context와 local LLM intent classification으로 확인한 뒤 related pending/promoted records 상태를 갱신한다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` §Requirements R11, §Key Flows F2, AE3. 핵심: correction updates or rejects existing records. {solo}
- [x] R2-T08 — label: successful use와 contradiction/correction 결과로 usefulness와 archive candidacy를 갱신한다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` §Requirements R12-R13. 핵심: decay follows later evidence. {solo}
- [x] R2-T09 — label: `start_task`와 retrieval injection이 default로 `promoted` memories만 반환하게 boundary를 고정한다. 포인터: `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` §Requirements R14-R15, §Key Flows F3, AE4. 핵심: pending memories are not injected unless explicitly requested. {solo}

### R3 — memory 신뢰 모델·스토어 내구성

- [x] R3-T01 — label: [R3-memory-trust-durability.md](../design/R3-memory-trust-durability.md)를 읽고 순서 있는 build 태스크로 쪼개 이 헤더 아래에 append한다. 포인터: `docs/design/R3-memory-trust-durability.md`, `docs/reviews/2026-07-02-memory-manager-design-review.md`. 핵심: §Requirements T(단일 승격 관문)→S(원자성·락·stale lock)→V(검증) 순서로 배치한다. {solo}
- [x] R3-T02 — label: creation·finish 경로가 우회하던 승격 관문을 `transitionMemory` 단일 통로로 고정한다 — `remember`/`record_failure` 스키마에서 `state` 제거, `finishTask` outcome은 항상 `candidate`. 포인터: `docs/design/R3-memory-trust-durability.md` §Requirements T1-T3, T8. 핵심: T3 "`promoted` is only ever assigned by `transitionMemory`" 불변. {solo}
- [x] R3-T03 — label: correction이 상태를 임의로 올리고 원문을 덮어쓰던 것을 downward-only 전이·비파괴 annotation·top-1 blast radius로 바꾸고 legacy vocabulary를 `normalizeState`로 방어한다. 포인터: `docs/design/R3-memory-trust-durability.md` §Requirements T4-T7. 핵심: T5 `correctionNote` 신규 필드(summary/content 불변)·T6 top-1 tie→`archiveCandidate`. {solo}
- [x] R3-T04 — label: full-file rewrite를 tmp+rename 원자 쓰기로, per-line 파싱을 corrupt-line 격리 읽기로 바꾸고 `appendRawEvent`의 무의미한 dedup 전체읽기를 제거한다. 포인터: `docs/design/R3-memory-trust-durability.md` §Requirements S1-S2, S6. 핵심: S2 skipped line은 `corrupt-lines.jsonl`로 quarantine, 재직렬화로 삼켜지지 않게. {solo}
- [x] R3-T05 — label: read-modify-write 사이클(`applyCorrectionHint`·`transitionMemory`·`markSuccessfulUse`·`finishTask` 세션갱신·`remember` repoNote)을 전부 `withLock` 안으로 넣고 lock에 `meta.json`(pid·createdAt) 기반 stale-lock steal을 더한다. 포인터: `docs/design/R3-memory-trust-durability.md` §Requirements S3-S4. 핵심: S4 holder pid dead 또는 createdAt>30s면 steal. {solo}
- [x] R3-T06 — label: Ollama 호출에 `AbortSignal.timeout`(embed 15s·generate 60s, env override)을 걸고 `finishTask` 세션 매칭을 project+harness 최신 active 기준으로 완화하며 `SELF_IMPROVE_HOOK_MODE`를 off|raw|smart로 검증한다. 포인터: `docs/design/R3-memory-trust-durability.md` §Requirements S5, S7-S8. 핵심: S5 timeout은 `OllamaError`로 surface. {solo}
- [x] R3-T07 — label: Ollama 없이 도는 `verify:offline` 게이트(build + store/config/text/graph 결정성 검사)를 신설한다. 포인터: `docs/design/R3-memory-trust-durability.md` §Requirements V3, §Acceptance. 핵심: `verify`는 integration gate로 유지, offline은 순수 store/config/text/graph만. {solo}
- [x] R3-T08 — label: 제거된 `state` 입력과 correction 비파괴 동작을 README에 반영한다(docs only). 포인터: `docs/design/R3-memory-trust-durability.md` §Scope boundaries. {solo}

### R4 — memory 파이프라인 재배치·회수 품질

- [x] R4-T01 — label: [R4-memory-pipeline-retrieval.md](../design/R4-memory-pipeline-retrieval.md)를 읽고 순서 있는 build 태스크로 쪼개 이 헤더 아래에 append한다. 포인터: `docs/design/R4-memory-pipeline-retrieval.md`, `docs/reviews/2026-07-02-memory-manager-design-review.md`. 핵심: §Requirements P(hook=logger+주입, lazy drain)·Q(threshold 랭킹·hub 제외·decay)·C(후보 리뷰 루프)·V — R3 완료를 전제한다. {solo}
- [x] R4-T02 — label: 저장되는 모든 이벤트 payload에 size-cap sanitize와 secret masking을 적용한다. 포인터: `docs/design/R4-memory-pipeline-retrieval.md` §Requirements P1-P2. 핵심: P1 sanitize를 PostToolUse뿐 아니라 UserPromptSubmit/Stop/PreCompact/SessionStart까지·P2 masking은 best-effort임을 README에 명시. {solo}
- [x] R4-T03 — label: hook을 fail-open logger+주입으로 좁힌다 — smart `UserPromptSubmit`는 threshold recall 결과를 stdout에 뿌리고, hook의 `startTask`/`finishTask` 호출과 `looksFailed` 자동기록을 제거한다. 포인터: `docs/design/R4-memory-pipeline-retrieval.md` §Requirements P3-P5, V2. 핵심: P3 recall 3s budget 초과·에러 시 stdout 없이 exit 0(fail-open)·hook은 세션 미생성·V2 삭제 동작에 묶인 verify 케이스를 같은 태스크에서 제거. {solo}
- [x] R4-T04 — label: checkpoint 추출·correction 스캔을 `appendRawEvent`에서 `drainPending()` 스토어 메서드로 옮기고 `process_pending` MCP 툴로 노출하며 진행 offset을 `pipeline-state.json`에 원자 저장한다. 포인터: `docs/design/R4-memory-pipeline-retrieval.md` §Requirements P6-P9, §Design decisions. 핵심: P6 drain은 `start_task`/`begin_turn`/`finish_task` 진입 시 호출·실패는 `candidate-errors.jsonl`로만·P7 detector는 user-authored text만·P8 window는 checkpoint의 harness+cwd로 필터(hook이 raw event에 harness 기록). {solo}
- [x] R4-T05 — label: `search()`를 relevance-first로 바꾼다 — minScore 필터 후 `score × boost` 정렬, graph 확장에서 hub 노드 제외, extraction conflict gate를 embedding similarity로 업그레이드. 포인터: `docs/design/R4-memory-pipeline-retrieval.md` §Requirements Q1-Q2, Q5. 핵심: Q1 boost=importance×usefulness×archive-penalty factor·Q2 `kind:`/`harness:` 및 degree>20 hub를 traversal 제외·Q5 cosine≥0.85+다른 summary가 conflict, auto-deprecation은 future trigger로 유보. {solo}
- [x] R4-T06 — label: `begin_turn`/`start_task` 응답에 memory id를 실어 `usedMemoryIds` 왕복을 가능케 하고, `begin_turn`의 dead `cwd` 파라미터를 정리하며, state 전이가 Obsidian·repo mirror note frontmatter를 다시 쓰게 한다. 포인터: `docs/design/R4-memory-pipeline-retrieval.md` §Requirements Q3-Q4, Q6. 핵심: Q6 `cwd`는 project hint로 배선하거나 제거—accepted-but-ignored 파라미터 금지·Q4 mirror의 `state`/`usefulness`/`archiveCandidate` 드리프트 차단. {solo}
- [x] R4-T07 — label: candidate record에 `memoryId`를 달고, gate-failed candidate를 `validated`로 구제하는 `accept_candidate` MCP 툴을 추가하며, `list_candidates` 출력을 actionable하게 만든다. 포인터: `docs/design/R4-memory-pipeline-retrieval.md` §Requirements C1-C3. 핵심: C2 `accept_candidate`는 `memoryId` 없는 candidate에서 `validated` memory 생성 후 candidate record를 locked atomic rewrite로 갱신·C3 출력은 `memoryId`와 validated 항목의 정확한 `promote_memory` 호출 포함. {solo}
- [x] R4-T08 — label: drain 시 `hook-events.jsonl`·`checkpoints.jsonl`이 cap 초과하면 오래된 이벤트를 `.archive.jsonl`로 회전한다. 포인터: `docs/design/R4-memory-pipeline-retrieval.md` §Requirements C4. 핵심: C4 candidate가 참조하는 evidence id는 회전 후에도 두 파일 모두 검색으로 resolvable·cap은 env-overridable(default 5000). {solo}
- [x] R4-T09 — label: `verify`/`verify:offline`에 R4 동작 검증 케이스를 추가한다 — hook stdout 주입·budget·no hook session·drain-on-tool-call·sanitize-all·masking·threshold+boost 순서·hub-free graph·`accept_candidate` 구제·extraction project/harness 태깅·rotation. 포인터: `docs/design/R4-memory-pipeline-retrieval.md` §Requirements V1, §Acceptance. 핵심: Acceptance—hook 경로 zero LLM 주입·gate-failed→validated→promoted 전 과정 MCP만·두 repo 공유 dataDir에서 project 오귀속 없음. {solo}

### R5 — R3·R4 구현 리뷰 후속 수정

- [x] R5-T01 — label: extraction의 무조건 fallback을 막는다 — `checkpoint.cwd`가 있는데 harness+cwd 스코핑이 빈 윈도우면 해당 marker는 추출을 건너뛰고(poison advance + candidate-errors 로그), fallback은 cwd 없는 checkpoint에만 허용한다. 포인터: `docs/reviews/2026-07-02-r3-r4-implementation-review.md` §F1. 핵심: R4 §Acceptance "extraction never attributes a memory to the wrong project" — mixed-usage(두 repo 공유 dataDir, 한쪽만 hook) verify 케이스 추가. {solo}
- [x] R5-T02 — label: secret masking 키 규칙을 exact-match에서 suffix-match로 바꿔 vendor-prefixed env 이름(`OPENAI_API_KEY`, `AWS_SECRET_ACCESS_KEY`)을 잡는다. 포인터: `docs/reviews/2026-07-02-r3-r4-implementation-review.md` §F2. 핵심: JSON 필드 형태 `{"OPENAI_API_KEY": "sk-..."}`가 통과하던 구멍 — offline verify masking 케이스에 두 env-이름 필드 shape 추가. {solo}
- [x] R5-T03 — label: `begin_turn`의 끊어진 usefulness echo 경로를 정리하고(세션 등록 또는 echo 지시문 제거 중 택일), MCP server `instructions` 문자열을 hook 재설계 이후 경계(hook=log+주입, lifecycle은 에이전트 호출)로 갱신한다. 포인터: `docs/reviews/2026-07-02-r3-r4-implementation-review.md` §F3, §F6. 핵심: F3 — `markSuccessfulUse`는 세션의 recalledMemoryIds 교집합만 인정하므로 세션 없는 echo는 조용히 버려진다. {solo}
- [x] R5-T04 — label: hook recall 쿼리가 sanitize된 긴 프롬프트(`{truncated, preview}`)를 unwrap하게 고치고(기존 `userAuthoredText`/`previewText` 재사용), hooks/README의 사라진 harness fallback(`SELF_IMPROVE_HARNESS`·payload 필드) 주장을 argv-only 현실에 맞게 수정한다. 포인터: `docs/reviews/2026-07-02-r3-r4-implementation-review.md` §F4, §F5. {solo}

### R6 — hook 경로 usefulness 강한 신호 (relay M81 worker echo 연동)

- [x] R6-T01 — label: hook 주입 블록에 memory id manifest 한 줄을 노출하고, 주입 직후 `MemoryInjection` raw 이벤트로 주입 증거를 append한다(fail-open 유지). 포인터: `docs/design/R6-hook-usefulness-echo.md` §H1-H2, §V. 핵심: H2 — 증거 없는 echo는 H3에서 credit 불가이므로 이 이벤트가 세션 없는 교집합 게이트의 근거다. {solo}
- [x] R6-T02 — label: Stop payload 강한-echo 계약(`usedMemoryIds`+`sessionOutcome:"success"`)을 drain에서 소비한다 — `hook_stop` checkpoint advance 시점에만, 직전 `hook_stop` 이후(같은 harness+cwd, live+archive)의 `MemoryInjection` 증거 합집합 ∩ echo를 기존 `markSuccessfulUse`로 credit하고, hooks/README에 계약을 문서화한다. 포인터: `docs/design/R6-hook-usefulness-echo.md` §H3-H5, §V, §Acceptance. 핵심: H3 — 증거 윈도우는 Stop-to-Stop(중간 PreCompact가 echo를 고아로 만들면 안 됨)·outcome 부재/error는 무credit·retryable break에서는 credit하지 않는다(at-most-once). H4 — 새 필드/카운터 금지, 기존 `markSuccessfulUse` 재사용. {solo}

### R7 — file-handoff 컨텍스트 + in-band echo (driver 의존 없는 강한 신호)

- [x] R7-T01 — label: hook 주입을 push에서 pull로 바꾼다 — recall 블록(manifest + Usage Echo 지시 포함)을 `<dataDir>/context/<nonce>.md`로 쓰고, stdout엔 self-describing 포인터 한 줄만 출력하며, `MemoryInjection` 이벤트에 `echoNonce`·`contextPath`를 기록한다. 포인터: `docs/design/R7-inband-echo.md` §E1, §V. 핵심: E1 — 컨텍스트 파일 write 실패 시 포인터 미출력(dangling pointer 금지, fail-open)·경로는 전부 dataDir 아래 절대경로(dirty worktree 금지). {solo}
- [x] R7-T02 — label: drain이 `hook_stop` advance 시 echo 파일을 수거한다 — nonce→주입 이벤트 결속, (파일 echo ∪ Stop-payload echo) ∩ 윈도우 증거를 window당 한 번의 `markSuccessfulUse`로 credit, credit 후 echo+context 파일 삭제, `sessionOutcome:"error"` veto, 두 디렉터리 orphan TTL 정리, hooks/README를 포인터-계약/파일-형식/2채널 규칙으로 갱신. 포인터: `docs/design/R7-inband-echo.md` §E2-E4, §V, §Acceptance. 핵심: E2 — 윈도우 닫히기 전(파일 nonce 이후 `hook_stop` 미도래)에는 소비 금지·credit-then-delete(정직한 echo 손실보다 드문 중복 +1 수용, 주석 명시). E3 — 관제면 error가 자기보고를 이긴다. {solo}
- [x] R7-T03 — label: T02의 temporal-window outcome 결속을 nonce-first 사다리로 격상한다 — Stop payload `recallPointer`(주입한 포인터 줄의 **opaque 원문 반사** — driver는 파싱하지 않고, nonce 추출 파서는 형식 소유자인 MM drain에 산다; 문자열 내 모든 `context/<nonce>` 매치 추출) > 공유 harness `sessionId`(hook이 prompt payload에서 추출해 `MemoryInjection`에 스탬프) > 마지막 fallback으로만 기존 temporal window. resolved set 기준으로 credit/veto를 한정하고(병렬 wave에서 cross-credit/cross-veto 금지), echo 파일이 아직 없는 resolved nonce는 소비하지 않으며(multi-Stop 하네스), hooks/README에 결속 사다리와 driver용 opaque 반사 권고를 추가한다. 포인터: `docs/design/R7-inband-echo.md` §E2-E3(개정판 결속 사다리), §V, §Acceptance. 핵심: E2 — 같은 harness+cwd에 교차(interleave)된 두 세션이 각자의 증거·outcome에만 결속되는 교차 세션 verify 케이스 필수·MM이 포인터 문구/경로 형식을 바꿔도 driver 무변경이 수용 기준. {solo}
- [x] R7-T04 — label: installer의 store split-brain을 고친다 — `.mcp.json`에만 `MEMORY_MANAGER_DATA_DIR=<pluginDir>/data`를 박고 hook 커맨드에는 env가 없어서, 설치본의 MCP 서버(drain·memory)와 hook(이벤트·recall)이 서로 다른 스토어를 보게 된다. env 미지정 시 override를 아예 쓰지 않아 양쪽이 `loadConfig()` 기본값(`~/.self-improvement-memory-mcp`)으로 자연 수렴하게 하거나, hook 커맨드에도 동일 dataDir을 실어라 — 어느 쪽이든 서버와 hook이 반드시 같은 스토어를 본다는 검증을 남긴다. 포인터: `scripts/install-codex-plugin.mjs`(env 기본값·`writeHooksConfig`), `src/config.ts` `loadConfig`. 핵심: drain은 hook이 쓴 이벤트를 못 보면 파이프라인 전체가 조용히 죽는다 — 설치 직후 스모크(이벤트 append → 같은 dataDir에서 관측)가 수용 기준. {solo}
- [x] R7-T05 — label: hook이 주입 시점에 `<dataDir>/echo/` 디렉터리를 미리 만든다 — Usage Echo 지시가 가리키는 경로에 worker가 셸 리다이렉트(`>`)처럼 부모를 안 만드는 방식으로 써도 실패하지 않게(2026-07-02 배포 스모크 실측 실패). 설계서 §E1의 "created lazily"를 "hook이 주입 시 생성"으로 명확화한다. 포인터: `docs/design/R7-inband-echo.md` §E1, 스모크 근거는 이 태스크 커밋 메시지에. 핵심: worker의 쓰기 도구를 가정하지 않는다 — echo 경로는 항상 즉시 writable해야 한다. {solo}
- [x] R7-T06 — label: installer가 `OLLAMA_EXTRACT_MODEL`/`OLLAMA_MODEL`을 `.mcp.json` env로 passthrough하게 하고(현재 `OLLAMA_EMBED_MODEL`만 실림), 설치 시 추출 모델이 로컬 Ollama에 실존하는지 확인해 없으면 명시 경고를 낸다 — 기본값 `llama3.2` 부재 머신에서는 추출이 전 checkpoint poison으로 조용히 죽는다(2026-07-02 배포 스모크 실측: 404 → 후보 0). 포인터: `scripts/install-codex-plugin.mjs` env 블록, `src/config.ts` `extractModel`. 핵심: 조용한 기능 사망 금지 — 모델 부재는 설치 시점에 사용자에게 보이게. {solo}

### R8 — MCP 회수 관측 통일

- [x] R8-T01 — label: search-serving MCP 툴 5개(`recall`·`search_lessons`·`self_reflect`·`begin_turn`·`start_task`)가 호출당 `McpRecall` raw 이벤트(sanitize된 query, 반환 id+score, 필터, `start_task`는 sessionId)를 fail-open으로 남기고, extraction 윈도우가 MM-internal 이벤트(`McpRecall`·`MemoryInjection`)를 제외하게 한다. 포인터: `docs/design/R8-mcp-recall-observability.md` §O1-O2, §V, §Acceptance. 핵심: O1 — 관측 전용, credit 경로 불변(이벤트명이 `MemoryInjection`이 아니어서 echo 교집합이 구조적으로 소비 불가)·zero-result도 기록(dead-recall율이 목적 지표)·O2 — echo 증거 수집은 `MemoryInjection`을 계속 읽고 LLM 추출 윈도우만 필터. {solo}

### R9 — 추출 컨텍스트 예산 (조용한 잘림 금지)

- [x] R9-T01 — label: `generateJson`에 `num_ctx`/`num_predict` options를 뚫고, extraction·correction 윈도우를 고정 예산(`SELF_IMPROVE_EXTRACT_CTX`, 기본 8192)에 맞춰 oldest-first로 명시적으로 절단한다 — 드랍 수를 프롬프트에 명기, `evidence.eventIds`는 포함된 이벤트만 참조. 포인터: `docs/design/R9-extraction-context-budget.md` §N1-N3, §V, §Acceptance. 핵심: 설계 §Design decisions — 고정 ctx+프롬프트 절단(동적 num_ctx는 drain마다 모델 리로드 유발)·토큰 추정은 CJK 보수 상수(≈chars/2.5)·모델이 못 본 이벤트를 증거로 인용하는 후보가 없어야 한다. {solo}

### R10 — drain 부하 제어 (예산·병합·herd 차단)

- [x] R10-T01 — label: `drainPending()` 1회가 수행하는 LLM 추출 횟수에 예산(`SELF_IMPROVE_DRAIN_BUDGET`, 기본 3)을 걸고, 잔여는 다음 drain으로 넘긴다 — `process_pending`은 빌 때까지 라운드를 돌고 처리량을 보고한다. 포인터: `docs/design/R10-drain-load-control.md` §D1, §V, §Acceptance. 핵심: LLM 비용 없는 advance(빈 윈도우·coalesced·echo credit)는 예산을 소모하지 않는다 — tool 호출 지연 상한 = 예산 × generate timeout. {solo}
- [x] R10-T02 — label: 같은 (harness, cwd) 스트림의 연속 pending checkpoint를 병합해 **최신 1개만 LLM 추출**(윈도우는 병합 스팬)하고 나머지는 coalesced로 advance하되, strong-echo credit(recallPointer/usedMemoryIds/sessionOutcome ∩ 증거)은 **checkpoint마다** 계속 수행한다. 포인터: `docs/design/R10-drain-load-control.md` §D2, §V, §Acceptance. 핵심: 추출 밀도는 증거 밀도를 따라야지 checkpoint 밀도(Claude는 턴마다 Stop)를 따르면 안 된다 — k개 same-stream Stop = credit k회 + 추출 1회가 수용 기준. {solo}
- [x] R10-T03 — label: cross-process drain 상호배제 — 전용 `.drain.lock`(기존 mkdir+meta.json+stale-steal 인프라 재사용, stale 임계 5분)을 non-blocking 획득하고, 잡혀 있으면 **대기 없이 즉시 skip**한다(`process_pending`만 짧은 재시도 허용). 포인터: `docs/design/R10-drain-load-control.md` §D3, §V, §Acceptance. 핵심: 병렬 wave의 MCP 서버들이 같은 백로그를 동시에 갈면 Ollama 뒤에서 직렬화돼 timeout이 적층된다 — 진 쪽은 0원에 통과. {solo}

### R12 — 추출 think-off (thinking 모델의 JSON 예산 보호)

- [x] R12-T01 — label: `generateJson`이 요청 body에 `think:false`를 싣고, 서버가 "모델이 thinking 미지원" 사유로 거부하면 `think` 없이 1회 재시도 후 (host, model)을 프로세스 내 skip set에 캐시해 이후 호출은 필드를 생략한다 — 그 외 에러는 `OllamaError`로 불변 전파, 호출자 투명. 포인터: `docs/design/R12-extraction-think-off.md` §J1, §V, §Acceptance. 핵심: §Origin — thinking이 `num_predict`를 소진해 response가 비는 실증 repro(2026-07-04)가 invalid JSON의 근본원인이다. §Design decisions — fallback-not-probing·env knob 없음·`RESPONSE_RESERVE` 불변. {solo}

### R13 — MM status CLI (읽기 전용 라이브 관측)

- [x] R13-T01 — label: 읽기 전용 라이브 status CLI(`npm run status`) — ANSI scroll-region 고정 헤더(GPU util·Ollama `/api/ps`·파이프라인 백로그)가 ~2s 갱신되고 그 아래로 로그 tail이 스크롤된다. 포인터: `docs/design/R13-status-cli.md` §S1-S4, §V, §Acceptance. 핵심: §Design decisions — read-only observer(무잠금·무쓰기·무drain)·no-dep sticky header·polling tail의 rotation-shrink 리셋·전 소스 degrade-graceful. {solo}

### R11 — repo knowledge recall (프로젝트 코퍼스 회수)

- [x] R11-T01 — label: per-project knowledge 인덱스를 구축한다 — 프로젝트 키는 cwd의 `.git`으로 해석(디렉터리=main checkout root, `gitdir:` 파일=worktree→main root 수렴, 실패 시 skip·fail-open)하고, `<root>/docs/knowledge/*.md` summary(frontmatter, `# ` 헤딩 fallback)를 content-hash 스캔해 새/변경분만 **공유 데드라인**(`remaining = min(SELF_IMPROVE_KNOWLEDGE_EMBED_MS, hook 시작 기준 데드라인 − 경과)`, 기본 2000ms — embed 직전 확인 + **in-flight embed도 잔여와 race해 초과 시 중도 포기**) 안에서 임베드하며, **embed 1건마다 `withLock` + atomic write-rename의 RMW로 증분 persist**(embed 호출은 잠금 밖)한다. 포인터: `docs/design/R11-repo-knowledge-recall.md` §K1, §Design decisions(warm-up·multi-writer·project identity), §V. 핵심: §Design decisions — 호출자(relay)는 stdout이 아니라 **프로세스 exit**을 기다려 8s에 kill하고 hook 말미 `process.exit(0)`이 in-flight를 죽인다(증분 persist 없으면 warm-up 미수렴); 인덱스는 hook↔drain 멀티-writer라 무잠금 rewrite가 상대의 embed/카운터를 지운다; basename·raw-cwd 키잉은 동명 레포 충돌·worktree 파편화를 만든다. {solo}
- [x] R11-T02 — label: knowledge 서빙 — 기존 memory recall과 **같은 query 임베딩**으로 인덱스 summary를 랭킹해 top-k(기본 5, `minScore` 공유)를 R7 컨텍스트 파일의 `## Repo Knowledge` 섹션(레포 상대 경로+summary 포인터)과 manifest·`MemoryInjection`의 `kn:<path>` id로 싣는다 — **주입 트리거 = (memory ∪ knowledge) 히트 비지 않음**(현 hook의 memory-0 조기 반환을 union으로 교체), **서빙 먼저·인덱싱은 그 뒤**(포인터는 새 embed를 기다리지 않음), 디렉터리 부재/콜드 인덱스는 섹션 생략, 기존 메모리 회수 출력 바이트 불변, fail-open. 포인터: `docs/design/R11-repo-knowledge-recall.md` §K2, §V, §Acceptance. 핵심: §K2 — memory 0 + knowledge N은 엣지가 아니라 relay-only 머신의 **주 서빙 모드**다. 레포가 source of truth(본문 ingest·레포 write 금지)·메모리와 별도 quota/섹션. {solo}
- [x] R11-T03 — label: Usage Echo 지시에 "미서빙이지만 실제 참고한 `docs/knowledge/` 경로(`kn:<path>`)도 남겨라"를 추가하고, drain의 echo 소비가 `kn:` 항목을 **분류 전 경로 정규화(`\`→`/`, 선행 `./` 제거)** 후 manifest ∩ echo → useCount(hit) / echo − manifest → missCount(miss)로 분류해 **`MemoryInjection` 이벤트의 cwd를 같은 프로젝트-키 규칙으로 해석한 인덱스에** 잠금 RMW로 기록하며(`markSuccessfulUse`·promotion 상태 불변, 미해석 경로 fail-open 무시, E3 error veto는 kn: 분류도 함께 폐기 — §K3에 의도로 명시), R8 스타일 recall 로깅에 knowledge hits+score(zero-hit 포함)와 miss 분류를 남긴다. 포인터: `docs/design/R11-repo-knowledge-recall.md` §K3, §V, §Acceptance. 핵심: v1은 관측 전용 — useCount/missCount는 랭킹 boost에 쓰지 않는다(데이터 전 피드백 루프 금지). miss 채널이 없으면 hit 데이터는 생존 편향이라 M9 메뉴 강등 근거가 못 된다. Windows worker의 `\` echo를 정규화 없이 비교하면 miss가 조용히 누락된다. {solo}

### A1 — 보안·데이터 경계 criticals

- [x] A1-T01 — label: git 추적 중인 개인 memory 스토어 백업 제거 + .gitignore 패턴 보강. 포인터: docs/plans/2026-07-04-audit-milestones.md §A1 {touches: .gitignore, data.pre-dogfood-backup-20260702/**}
- [x] A1-T02 — label: sanitize.ts 시크릿 마스킹 전면 보강(PEM·URL userinfo·bare token·keyed value·quoted value·suffix) + 총량/배열 캡. 포인터: docs/plans/2026-07-04-audit-milestones.md §A1 {touches: src/sanitize.ts, scripts/verify-offline.mjs}
- [x] A1-T03 — label: hook.ts fail-open 전면화: off 모드 선차단, top-level try/catch, stdin/serve 공용 deadline, logHookError 헬퍼+캡. 포인터: docs/plans/2026-07-04-audit-milestones.md §A1 {touches: src/hook.ts, scripts/verify-offline.mjs}
- [x] A1-T04 — label: 주입 텍스트 한 줄화 + 추출 프롬프트 데이터 경계 + gate-탈락 후보의 contradiction 마킹 차단. 포인터: docs/plans/2026-07-04-audit-milestones.md §A1 {touches: src/checkpoints.ts, src/index.ts, src/store.ts, scripts/verify.mjs}
- [x] A1-T05 — label: finish_task checkpoint payload sanitize + discardEchoFiles 경로를 dataDir에서 파생. 포인터: docs/plans/2026-07-04-audit-milestones.md §A1 {solo}
- [x] A1-T06 — label: OLLAMA_HOST가 localhost가 아니면 stderr 경고 (local-only 경계 가시화). 포인터: docs/plans/2026-07-04-audit-milestones.md §A1 {touches: src/config.ts, scripts/verify-offline.mjs}

### A2 — 스토어 동시성·내구성 criticals + 라이브 파이프라인 소생

- [x] A2-T01 — label: 락 steal/release 의미론 정비: metaless 회수, deadline 대기, rename-claim steal, owned release, createdAt 방어 + acceptCandidate locked claim. 포인터: docs/plans/2026-07-04-audit-milestones.md §A2 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A2-T02 — label: atomicWrite 강화: per-write 고유 tmp 이름 + memories/pipeline-state fsync. 포인터: docs/plans/2026-07-04-audit-milestones.md §A2 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A2-T03 — label: 북키핑-전용 창은 generate 없이 advance + 실제 하네스 payload 픽스처 커버리지. 포인터: docs/plans/2026-07-04-audit-milestones.md §A2 {touches: src/store.ts, src/checkpoints.ts, scripts/verify-offline.mjs}
- [x] A2-T04 — label: 추출 루프 내구성: contradiction 마킹 locked 재읽기화 + 후보 선persist + remember() 미러 실패 log-and-swallow. 포인터: docs/plans/2026-07-04-audit-milestones.md §A2 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A2-T05 — label: 재파생 멱등성: 동일 후보 중복/원본 오염 차단 + conflict 게이트에서 superseded·candidate 제외. 포인터: docs/plans/2026-07-04-audit-milestones.md §A2 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A2-T06 — label: 드레인 견고화: offset clamp, offset-reset 재적용 bound, drain 락 liveness refresh, never-throws 강제. 포인터: docs/plans/2026-07-04-audit-milestones.md §A2 {touches: src/store.ts, scripts/verify-offline.mjs}

### A3 — 파이프라인·recall correctness

- [x] A3-T01 — label: 창 스코핑 일괄: 추출 창·temporal echo 창 하한을 same harness+cwd로, cwd-less marker의 project 오귀속 차단. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A3-T02 — label: ollama.ts 분류/견고화: 404는 retryable, envelope 이상은 명시 에러, legacy embed fallback 도달 가능하게. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/ollama.ts, docs/knowledge/drain-offset-retryable-vs-poison.md, scripts/verify.mjs}
- [x] A3-T03 — label: extractFromCheckpoint 반환 계약 확장 + DrainSummary failures/stop-reason 채널 + process_pending 정직 보고. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/store.ts, src/index.ts, scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A3-T04 — label: 추출 창 트리밍 가치 인지화(user prompt 보존) + 후보 수 캡 + 중복 embed 제거 + 트림 O(n²) 제거. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A3-T05 — label: Ollama 불통 시 rotation 완전 정지 해제(경계 절단) + 추출이 archive를 읽게. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A3-T06 — label: correction 스캔 스코핑: O2 필터 + same-stream 컨텍스트 + 한국어 힌트 프리필터 정밀화. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A3-T07 — label: state 정규화 안전화: 누락/미지 state는 candidate, 내부 타입에서 promoted 생성 봉쇄. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/store.ts, src/types.ts, scripts/verify-offline.mjs}
- [x] A3-T08 — label: correction 신호 보존·가시화: usefulness echo의 리뷰 플래그 삭제 방지 + correctionNote 렌더/append. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/store.ts, src/text.ts, src/index.ts, src/integrations.ts, src/checkpoints.ts, scripts/verify-offline.mjs}
- [x] A3-T09 — label: 그래프 확장이 직접 RELATED_TO 이웃을 반환하게 + 그래프 노드에 state 속성 추가. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/graph.ts, scripts/verify.mjs}
- [x] A3-T10 — label: 세션 계약: already-finished 정직 보고, 다중 active 추측 거부, start_task 무필터 recall, 행 read-normalize. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/store.ts, src/index.ts, scripts/verify-offline.mjs}
- [x] A3-T11 — label: sync_graphify 정비: async+timeout, win32 .cmd 스폰, initProject 기본 false, 실패 보고 정직화. 포인터: docs/plans/2026-07-04-audit-milestones.md §A3 {touches: src/index.ts, scripts/verify.mjs}

### A4 — 신뢰성·성능 — 스케일·랭킹·관측성

- [x] A4-T01 — label: 핫패스 recall을 전체 파일 파싱에서 분리 (promoted sidecar 또는 embedding 분리 저장). 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/store.ts, src/hook.ts, scripts/verify-offline.mjs}
- [x] A4-T02 — label: creditWindowEcho의 archive full-parse 제거(live-first) + archive 보존 창 도입. 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A4-T03 — label: memories/candidates/candidate-errors 성장 bound: compaction·rotation을 drain phase에 추가. 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/store.ts, scripts/verify-offline.mjs}
- [x] A4-T04 — label: 검색 랭킹/보고 정합 스윕: boost 창 축소, rankScore 표시, graph/cosine 분리, tags OR, mismatch 카운트, 죽은 옵션. 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/store.ts, src/index.ts, src/types.ts, scripts/verify-offline.mjs}
- [x] A4-T05 — label: knowledge 인덱스 견고화: readFile 실패 시 카운터 보존, stat 短絡, BOM strip, win32 case-fold. 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/knowledge.ts, scripts/verify.mjs}
- [x] A4-T06 — label: hook recall 관측성: budget-lost 로그, memory 스코어 포함 로깅, zero-hit 로그 절감. 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/hook.ts, scripts/verify-offline.mjs}
- [x] A4-T07 — label: status CLI 스윕: rotation 후 tail 재출력 방지, poll 재진입/에러 가드, 백로그 정확화, 에러/모델 신호. 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/status.ts, scripts/verify.mjs}
- [x] A4-T08 — label: 임베딩 텍스트 형태 정리(스캐폴드 제거 + embeddingVersion 실효 bump) + knowledge corpus 별도 threshold. 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/text.ts, src/knowledge.ts, src/config.ts, src/store.ts, src/hook.ts, scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A4-T09 — label: integrations 미러 스윕: temp+rename, slugify 한글 보존 + 파일명 충돌 disambiguator, Lesson 섹션, 태그 hyphenate. 포인터: docs/plans/2026-07-04-audit-milestones.md §A4 {touches: src/integrations.ts, src/text.ts, scripts/verify.mjs, scripts/verify-offline.mjs}

### A5 — 설치기·설정·패키징 DX

- [x] A5-T01 — label: 설치기를 staged swap으로: 임시 dir에서 build/copy/npm ci 후 rename 교체. 포인터: docs/plans/2026-07-04-audit-milestones.md §A5 {touches: scripts/install-codex-plugin.mjs, scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A5-T02 — label: 설치기 체크 정비: graphify는 WARNING으로, embed 모델 presence 체크, marketplace 손상 복구, docs/ 복사 제거. 포인터: docs/plans/2026-07-04-audit-milestones.md §A5 {touches: scripts/install-codex-plugin.mjs, scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A5-T03 — label: env override의 hook/server parity: 훅 커맨드에도 전파 + 7개 튜닝 var pass-through. 포인터: docs/plans/2026-07-04-audit-milestones.md §A5 {touches: scripts/install-codex-plugin.mjs, scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A5-T04 — label: config 검증/기본값 단일화: 숫자 env 경고, minScore 범위, extractCtx clamp, extractModel required. 포인터: docs/plans/2026-07-04-audit-milestones.md §A5 {touches: src/config.ts, src/store.ts, scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A5-T05 — label: 패키징/진입점 정리: private:true, hooks.json 템플릿화, .mcp.json 레포-상대화, prestatus, ps1 exit code. 포인터: docs/plans/2026-07-04-audit-milestones.md §A5 {touches: package.json, hooks/hooks.json, .mcp.json, scripts/install-codex-plugin.ps1, scripts/verify.mjs, scripts/verify-offline.mjs}

### A6 — 테스트 커버리지 갭

- [x] A6-T01 — label: trust-gate 부정 커버리지: 상향 correction 클램프, candidate→promoted 거부, 강등 후 recall 제외. 포인터: docs/plans/2026-07-04-audit-milestones.md §A6 {touches: scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A6-T02 — label: 훅 행(hang) 시나리오 테스트 + 모든 execFileSync 호출에 timeout. 포인터: docs/plans/2026-07-04-audit-milestones.md §A6 {touches: scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A6-T03 — label: 라이브 게이트 안정화: R11-K2 clean-exit 단언 + extract 모델 pin/presence probe. 포인터: docs/plans/2026-07-04-audit-milestones.md §A6 {touches: scripts/verify.mjs, scripts/verify-offline.mjs}
- [x] A6-T04 — label: 검증 하네스 hygiene: fileURLToPath root, 핸들러 밖 assert, ambient env 차단, tmp dir 정리. 포인터: docs/plans/2026-07-04-audit-milestones.md §A6 {touches: scripts/verify.mjs, scripts/verify-offline.mjs}

### A7 — 품질·단순화 스윕

- [x] A7-T01 — label: verify 스크립트 공용 라이브러리 추출 + 중복 스텝/헬퍼 정리. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {touches: scripts/verify.mjs, scripts/verify-offline.mjs, scripts/verify-lib.mjs, package.json}
- [x] A7-T02 — label: store append 경로 단순화: appendMemory/appendSession 한 줄 append, repoNotePath 사전 계산, graphify export 중복 제거. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {touches: src/store.ts, scripts/verify-offline.mjs, scripts/verify.mjs}
- [x] A7-T03 — label: store.ts 트리비얼 스윕: 락 병합, 배치 로그, receivedAt 규칙, kinds 파생, errorLog 명명, preview 헬퍼 통일. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {touches: src/store.ts, src/checkpoints.ts, src/status.ts, scripts/verify-offline.mjs, scripts/verify.mjs}
- [x] A7-T05 — label: MCP 스키마 강화: 빈 record_failure 거부, status enum, 길이 상한, isError, deprecate 도구, datetime offset, repoDir. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {touches: src/index.ts, scripts/verify-offline.mjs, scripts/verify.mjs}
- [x] A7-T06 — label: MCP 응답 DX: 크레딧 카운트, state 필터, recall 3중 복붙 통합, candidate-id 안내, begin_turn 섹션 중복 제거. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {touches: src/index.ts, src/store.ts, scripts/verify-offline.mjs, scripts/verify.mjs}
- [x] A7-T07 — label: lastUsedAt 소비자 결정: staleness 페널티 배선 또는 필드 삭제 + Overview 비목표 명시. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {touches: src/store.ts, Overview.md, scripts/verify-offline.mjs, scripts/verify.mjs}
- [x] A7-T08 — label: 소형 헬퍼 스윕: cosine 차원 체크, 죽은 코드/타입/키 정리, checkpoint regex. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {touches: src/math.ts, src/types.ts, src/checkpoints.ts, src/inspect.ts, scripts/verify-offline.mjs, scripts/verify.mjs}
- [x] A7-T04 — label: store.ts 순수 추출/정정/랭킹 헬퍼를 src/extraction.ts로 분리. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {touches: src/store.ts, scripts/verify-offline.mjs, scripts/verify.mjs}
- [x] A7-T09 — label: tsconfig 강화: noUncheckedIndexedAccess·noImplicitOverride·sourceMap + 파생 오류 수정. 포인터: docs/plans/2026-07-04-audit-milestones.md §A7 {solo}

### A8 — 문서 정합화

- [x] A8-T01 — label: Overview.md 갱신: 현재 위치 R6-R13, R11 corpus, hook 예산 표기, 미러 게이트 예외 명시. 포인터: docs/plans/2026-07-04-audit-milestones.md §A8 {touches: Overview.md}
- [x] A8-T02 — label: README.md 갱신: R7 포인터 계약, 도구 목록 보완, 경로 placeholder화, 재시작 안내, verify:offline. 포인터: docs/plans/2026-07-04-audit-milestones.md §A8 {touches: README.md}
- [x] A8-T03 — label: hooks/README.md에 R11 반영: Repo Knowledge 섹션, kn: manifest/miss 채널, hit/miss 크레딧 규칙. 포인터: docs/plans/2026-07-04-audit-milestones.md §A8 {touches: hooks/README.md}
- [x] A8-T04 — label: .env.example 전체 변수 나열 + '.env는 자동 로드되지 않음' 명시, README copy 지시 수정. 포인터: docs/plans/2026-07-04-audit-milestones.md §A8 {touches: .env.example, README.md}
- [x] A8-T05 — label: knowledge/design 문서 정정: Windows pipe-blocking 오류 주장, R7 §E2 orphan TTL 문구. 포인터: docs/plans/2026-07-04-audit-milestones.md §A8 {touches: docs/knowledge/hook-budget-race-needs-explicit-exit.md, docs/design/R7-inband-echo.md}

### R14 — knowledge-served stdout 신호 (relay 메뉴-강등 fallback 전제)

- [x] R14-T01 — label: recall stdout에 knowledge-served 마커 — `## Repo Knowledge` 섹션이 실제 서빙된 호출에서만 pointer 다음 줄에 `mm-knowledge-served: <k>`(k=서빙된 kn: 문서 수, ≥1) 한 줄을 출력한다. 미서빙이면 라인 자체 없음(k=0 금지) — corpus-less 레포의 pre-R14 stdout byte-identity 유지. 포인터: docs/design/R14-knowledge-served-signal.md §S1, §V. 핵심: §Design decisions — in-band 한 줄(구 relay엔 verbatim 통과로 무해, 신 relay가 strip; 부재=무신호=메뉴 유지 fail-open), 새 이벤트 없음(evidenceEvent가 이미 kn: id 보유), 순수 seam은 buildRecallInjection·출력은 hook.ts. {touches: src/checkpoints.ts, src/hook.ts, scripts/verify-offline.mjs, scripts/verify.mjs}

### R15 — recall ranking replay eval + proposals (Tier 1)

- [x] R15-T01 — label: label export — join R8 recall logs × K3 hit/miss × drain outcomes into a machine-readable artifact in the data dir (E3 veto applied, path normalization, no repo writes). 포인터: docs/design/R15-recall-replay-eval.md §E1, §V. 핵심: §Design decisions — format MM-owned; absence degrades consumers fail-open (auto-relay M139 read-only dependency). {solo}
- [x] R15-T02 — label: replay eval harness — variant config in (boost/top-k/minScore/embedding source) → replay logged calls → scored report (hit ranking quality, miss coverage, token budget, pre/post-M129 segmentation, sample gate). 포인터: docs/design/R15-recall-replay-eval.md §E2, §V. 핵심: identity check — incumbent config replay must reproduce logged rankings; serving path untouched. {solo}
- [x] R15-T03 — label: first proposal round (usefulness boost) — run E2 over boost variants, emit human-gateable proposal doc or honest insufficient-sample report (proposal file follows auto-relay M139 §Scope 2 convention: docs/proposals/ + status frontmatter). 포인터: docs/design/R15-recall-replay-eval.md §E3. 핵심: propose-only — deployment is a follow-up milestone after the human gate. {solo}

- [x] R15-T04 — label: E1/E3 리포트에 McpRecall↔MemoryInjection binding coverage 표면화 — label-export artifact와 propose(E3 sample-gate) 리포트에 spine McpRecall 수·MemoryInjection 수·bound/unbound(=점수채널 미로깅) 카운트를 실어, effectiveSample=0이 "데이터 없음"인지 "서빙 훅이 점수 미로깅(stale-install)"인지 구별되게 한다. 포인터: docs/design/R15-recall-replay-eval.md §E1·§Design decisions(sample gate). 핵심: 근본원인·물증은 docs/knowledge/recall-label-export-starved-by-stale-installed-hook.md 지목. 예외: offline observability만 — 서빙/훅 불변(재배포는 operator 소관), 필요시 서빙 변경은 follow-up로 제안만. regression: 매칭 McpRecall 있는 injection은 bound+scored, McpRecall 없는 injection은 unbound로 계상(침묵 드롭 금지). {touches: src/label-export.ts, src/propose.ts, scripts/verify-offline.mjs}

### R16 — relay-triggered drain (자동 배수 트리거)

- [x] R17-T01 — label: opencode 플러그인을 레포 tracked 템플릿으로 vendor(`integrations/opencode/plugin.ts`) + 수동 설치 절차 문서화 — 라이브 `~/.config/opencode/plugins/memory-manager.ts`와 동작 동일(이벤트 배선·harness·payload 형태 불변), 절대 경로는 placeholder화. 포인터: docs/design/R17-opencode-plugin-parity.md §S1, §V, §Acceptance. 핵심: hooks/hooks.json·.mcp.json 템플릿 패턴 지목(레포=source of truth); 플러그인은 `@opencode-ai/plugin` 런타임 의존이라 tsconfig 제외(hooks.json급 템플릿 아티팩트). 예외: 레포 tsc/verify 밖 외부-런타임 wiring 어댑터 — 먼저-실패-테스트 예외(§V), 검증은 manual opencode smoke. {solo}

### R17 — opencode 플러그인 vendoring + hook parity

- [x] R17-T02 — label: 띄워진 hook의 env parity — 플러그인 spawn이 `loadConfig()` 소비 var 전부(dataDir·OLLAMA_*·SELF_IMPROVE_*)를 명시 전달해 hook과 MCP 서버가 같은 store·같은 모델로 수렴(현재 "기본값 우연 일치"를 명시 parity로 대체). 포인터: docs/design/R17-opencode-plugin-parity.md §S2. 핵심: docs/knowledge/installer-mcp-env-must-match-loadconfig-defaults.md 지목(동일 split-brain class + 부분 전달=완결성 함정, loadConfig 실제 소비 목록 기준). 예외: 외부-런타임 어댑터 — 검증은 manual smoke(같은 store 확인); S2 parity를 순수 resolver로 뽑을 때만 verify:offline 단언 추가. {solo}
- [x] R17-T03 — label: PostToolUse tool_input 충실도 — `tool.execute.after`의 `{command: args.command ?? args.cmd ?? tool}` 붕괴 제거하고 실제 tool 인자를 tool_response와 동일한 sanitize/truncate 상한으로 보존. 포인터: docs/design/R17-opencode-plugin-parity.md §S3. 핵심: 붕괴 지점은 플러그인 `tool.execute.after` 핸들러; 상한은 tool_response와 동형 유지(다KB tool_input이 raw 이벤트 부풀림 방지). 예외: 외부-런타임 어댑터 — 검증은 manual opencode smoke(붕괴 없이 인자 보존 확인). {solo}
- [x] R16-T01 — label: `npm run drain` CLI 진입점(`src/drain.ts`→`dist/drain.js`) — pending 파이프라인을 완주까지 배수하는 sanctioned 커맨드. `process_pending`의 `for(;;)` 배수 루프를 `MemoryStore.drainAll()` 공유 seam으로 추출해 MCP tool과 CLI가 같은 함수를 부른다(루프 복붙 금지). env-less: `loadConfig`로 `OLLAMA_EXTRACT_MODEL`(ambient/persistent User env) 해석 → hook과 동일 모델. 완주 요약(checkpoints/coalesced/extractions/failures/rounds/stopReason) stdout, clean drain=exit0·retryable/lock-held도 0(relay 루프 안 깸)·fatal만 비0. 포인터: docs/design/R16-relay-triggered-drain.md §S1-S3, §V, §Acceptance. 핵심: §Design decisions·§S2 — `drainAll`은 `drainPending`을 감싸는 얇은 래퍼(새 offset/lock/rotation 로직 금지, waitForLock으로 락 경합 흡수, crash-safety는 기존 머신에 위임). 예외: offline 검증은 bookkeeping-only 체크포인트로 Ollama 없이 완주(실추출은 integration); 배수는 여전히 hook에 안 넣음(hook latency 불변). {touches: src/drain.ts, src/index.ts, src/store.ts, package.json, scripts/verify-offline.mjs, scripts/verify.mjs}

### R18 — 2026-07-10 repository improvement design 실행

- [x] R18-T01 — label: tracked 개인 백업 격리 — `data.pre-dogfood-backup-20260702/**`를 repo 밖 안전 위치로 보존(checksum 대조) 후 index에서 untrack하고, `git ls-files` 기반 forbidden-path guard를 offline gate에 추가하며, `docs/runbooks/recovery.md`(신규)에 history 대응·rotation 절차를 문서화한다. 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T1·§11 Q1. 핵심: §P1 Evidence — 커밋 06fe0dd(A1-T01)는 `.gitignore`에 `data.*/`만 추가했고 untrack이 누락돼 4개 파일이 여전히 추적 중; 도입 커밋 359403a는 origin/main(비공개 GitHub) 조상. 예외: history rewrite·원격 조치 실행은 범위 밖 — runbook 문서화까지만(사람 승인 게이트). {solo}
- [x] R18-T02 — label: local-only Ollama 경계 강제 — non-loopback(및 URL parse 실패) `OLLAMA_HOST`는 outbound fetch 전에 기본 차단, `SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true` explicit opt-in만 허용(Q2는 opt-in 지원으로 확정), MCP/CLI는 actionable config error로 중단·hook은 bounded 로그 후 exit 0 fail-open, status에 opt-in 상태 표시. 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T2·§5 데이터·보안 경계 강제. 핵심: §P2 — 현재 malformed `OLLAMA_HOST`는 경고조차 우회한다(`config.ts` parse-swallow). {solo}
- [x] R18-T03 — label: hook 전 경로 absolute deadline — hook 시작 시 만든 `deadlineAt`을 stdin·store lock 대기·`appendRawEvent`·recall/knowledge 인덱싱에 전달해 fresh/contended/stale lock·hanging Ollama 전부에서 configured budget 안에 exit하고, deadline lock-miss 후에는 같은 store lock으로 진단을 쓰지 않는다(bounded `hook-errors.jsonl`만 best-effort). 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T3·§6 주요 인터페이스. 핵심: §P3 — `RECALL_BUDGET_MS`는 recall만 감싸고 선행 `appendRawEvent`의 `withLock` 대기(최대 35s)는 예산 밖. {solo}
- [x] R18-T04 — label: drain wall-clock budget과 MCP timeout 정합 — absolute deadline을 generate와 candidate embedding에 전달하고 `deferredCandidates`·`deadline` stop reason을 summary에 보고, MCP entry는 bounded drain·CLI `drainAll`은 full drain 유지, generate-중 deadline=checkpoint pending vs candidate persist-후 deadline=checkpoint advance를 구분한다. 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T4·§6 주요 인터페이스. 핵심: §P4 — budget은 generate 횟수만 세고 후보당 embed(≤10×15s)는 무예산이라 extraction 1회가 `.mcp.json` 120s tool timeout을 초과 가능; T03의 store deadline option을 재사용. {solo}
- [x] R18-T05 — label: opencode 설정 single source — plugin spawn이 hook child에 config source를 명시 주입하고 README의 opencode MCP-block env 중복 안내를 persistent ambient env 단일 권고로 교체(Q4 확정), `sessionId` shadow·tool output fail-open serialization 고정, template transpile/parity 검증을 추가한다. 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T5·§11 Q4, docs/design/R17-opencode-plugin-parity.md §S2. 핵심: R17-T02 커밋(86378c2)은 handoff 문서만 변경 — `plugin.ts`에 env parity 코드가 랜딩한 적 없고 현재 spawn 호출엔 env 옵션 자체가 없다(§S2 acceptance 미충족); docs/knowledge/installer-mcp-env-must-match-loadconfig-defaults.md의 split-brain class 동일. {solo}
- [x] R18-T06 — label: memory row read-normalize + sidecar error-path lock 탈출 — memory row의 필수 identifier/time/array 필드를 read-normalize하고 복구 불가 row는 reason과 함께 quarantine, promoted sidecar 실패 로깅은 lock 밖(또는 lock-free best-effort)으로 옮겨 source-of-truth mutation을 지연시키지 않는다. 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T6. 핵심: §P6 — modern-row branch가 `...raw` spread로 `occurredAt`/`tags` 무검증 통과, `list()` 정렬에서 TypeError; §P7 — `logStoreError`→`withLock` 재진입이 ~30s 후 자기 lock을 steal해 exclusivity까지 깨진다. {solo}
- [x] R18-T07 — label: raw evidence turn-level durability contract — checkpoint boundary(Stop/PreCompact)에서 event file·marker를 flush하는 방안을 latency 측정 후 채택하고, threshold 초과 시 현 append 성능 유지 + power-loss ceiling 명시로 결정한다(Q5는 측정-후-결정) — 어느 쪽이든 보장 범위(process-crash vs power-loss)를 ADR로 고정. 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T7·§11 Q5. 핵심: §P8 — event/checkpoint append만 fsync 없는 `appendFile`(memories/sessions는 `appendLineSynced`); T03의 hook latency budget이 선행. {solo}
- [x] R18-T08 — label: durable usage label로 offline evaluation 복원 — echo 소비 직전 `usage-labels.jsonl`에 stable id·nonce·sessionId·servedIds·echoedIds·hits/misses·outcome을 가진 append-only classification record를 남기고, exporter는 durable record 우선 + legacy surviving echo fallback + id/nonce dedup, live file은 `eventLogCap` 동일 cap으로 bounded compaction한다. 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T8·§6 데이터 모델. 핵심: §P9 — `creditWindowEcho`가 credit/veto 후 echo/context 파일을 삭제해 export가 굶는다; knowledge-echo `McpRecall`은 `returnedMemoryIds`가 없어 `joinLabels`가 shape-invalid로 skip. {solo}
- [x] R18-T09 — label: YAML-safe mirror + MCP 입력 budget 통일 — frontmatter scalar를 공통 YAML-safe quoting helper 하나로 직렬화하고, `begin_turn`/`recall`/`search_lessons`/`self_reflect`/`start_task`의 task/query/project/harness/tags에 memory schema의 shared cap을 적용한다(truncate가 아닌 명시 error). 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T9. 핵심: §P10 — `correctionNote`만 quoted, project/harness/source/tags는 raw interpolation; §P12 — `search_lessons` query도 무상한(설계서 P12 목록에 누락된 표면). {solo}
- [x] R18-T10 — label: 신규 회귀 node:test 분리 + cross-platform CI — R18 회귀부터 `test/**/*.test.mjs`(native `node:test`, 신규 dependency 금지)로 두고 기존 verify 스크립트는 orchestration/integration lane으로 유지, offline lane을 GitHub Actions windows+linux matrix로 실행한다(Q7: GitHub 원격 존재 → hosted runner 사용). 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T10. 핵심: §P11 — `integrations/opencode/plugin.ts`는 tsconfig include(`src/**/*.ts`) 밖·양 gate 밖. 예외: workflow 파일 추가까지만 — 활성화는 push 시점(사람 승인 영역)에 따른다. {solo}
- [x] R18-T11 — label: `MemoryStore` pure seam 이동 + 운영 snapshot 정리 — T03/T04/T06에서 test-locked된 pure helper만 `src/persistence.ts`/`src/pipeline.ts`로 이동(빈 abstraction 선생성 금지)하고 `PipelineSnapshot`을 status와 `memory_stats`가 공유하게 하며 Overview를 reviewed commit reality로 갱신한다. 포인터: docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md §T11·§6 모듈 구성. 핵심: §7 의존성 — R18-T03·T04·T06·T08·T09 green 이후에만; public MCP tool/CLI/file format 불변이 acceptance. {solo}

### R19 — 파이프라인 건강 점검: event backlog·GC·echo 멱등성

- [x] R19-T01 — label: 전수 건강 진단 리포트 — pending 이벤트 7,212건(hook-events 12,212 − eventOffset 5,000, 2026-07-10 23시 실측) 조성 원인을 유입률 vs drain 처리량/트리거 빈도로 분해하고, usage-echo 소비의 멱등성 경로(재소비 이중 계상을 무엇이 막는지 — event offset 커서와 달리 echo/ 파일 58개는 7/4분부터 잔존)를 코드로 확정해 핀하며, GC 대상 규모(echo 58·context 986·knowledge 인덱스 3벌)를 표로 산출한다. read-only 진단 — 산출은 docs/reports/2026-07-11-r19-health.md, 수리 방향이 아래 T02~T04와 다르면 리포트에 명시(태스크 자체 수정은 금지, 후속은 human gate). {solo}
- [x] R19-T02 — label: event backlog 캐치업 + 처리량 균형 — 기존 drain 파이프라인을 재사용해 eventOffset을 최신까지 소화하는 1회성 catch-up 경로(R18-T04의 absolute deadline·MCP timeout 정합 불변 — hook 경로 밖 배치/idle 실행)를 만들고, 정상 상태에서 유입≤처리가 유지되게 배치 크기/트리거를 조정한다. T01 리포트를 입력으로 참조. {solo}
- [x] R19-T03 — label: echo/context GC — 소비 완료된 echo·context 파일을 hook-events.archive.jsonl 전례(회전 패턴)대로 archive/제거하는 retention을 추가하고, GC 후에도 echo 재소비 이중 계상이 없음을 회귀로 핀한다(T01이 확정한 멱등성 메커니즘 기준). 데이터 소실 금지 — 미소비분은 GC 대상 아님. {solo}
- [x] R19-T04 — label: backlog 임계 경고 표면화 — pending 이벤트 수가 임계(기본 2,000, 설정 가능)를 넘으면 status/CLI 표면에 경고 한 줄을 노출한다(7,212건까지 무신호였던 재발 방지 — 침묵 금지). public MCP tool/CLI/file format 불변. {solo}
- [x] R19-T05 — label: 추출 모델 기본값 llama3.2 → ornith:9b 교체 — `loadConfig` fallback(src/config.ts)·reference `.mcp.json`·`.env.example`·installer 기본값(scripts/install-codex-plugin.mjs `resolveInstallEnv`)과 그 기본값을 핀한 verify-offline 단언을 **한 세트로** 갱신한다(단일-기본값 불변: docs/knowledge/installer-mcp-env-must-match-loadconfig-defaults.md · ollama-model-presence-bare-name-is-latest.md — 태그 표기 `ornith:9b` 정확히). 근거: 2026-07-10 대화형 스모크 — llama3.2는 한국어 선호 2건이 든 추출 창에서 4/4 빈 candidates(창 소비·산출 0), ornith:9b는 같은 창에서 canReviewCandidate 통과 후보 생성 + think:false 정상. 설치본 `.mcp.json`·persistent User env는 이미 ornith:9b — 이 태스크는 env-less fallback 표면 정합만. {solo}

### R20 — 에러 로그 위생

- [x] R20-T01 — label: candidate-errors 성분 분리 — logStoreError 레코드에 additive severity 필드(kind: skip|info|failure)를 도입해 쓰는 시점에 분류(스킵: bookkeeping-only·scoping-empty / 정보성: candidate-cap·deadline-deferred·echo-orphan / 실패: invalid JSON·timeout·unreachable·mirror·echo-credit·correction 오류)하고, status·memory_stats의 err 집계(src/pipeline.ts deriveBacklog errorCounts → src/status.ts 상태줄)는 실패만 세며 스킵/정보성은 별도 카운트로 표기한다. kind 없는 레거시 라인은 1회 message-패턴 소급 분류 또는 legacy 버킷 분리(cap 회전으로 자연 소멸) 중 작은 구현을 택한다. hook-errors.jsonl은 전부 실패 성격이라 현행 유지. 핵심: 2026-07-16 실측 — candidate-errors 3,021건 중 실패는 ~860(invalid JSON 815·timeout 45)뿐이고 bookkeeping-only 스킵 1,385·echo-orphan 753이 섞여 status "err 3021"이 건강 오판을 유발. 스킵/정보성 기록 자체의 제거는 금지(공짜 전진·GC의 감사 흔적 — user-visible error reporting 불약화). {solo}

### R21 — consent-gated local in-process embedding (zero-config 배포 전제)

- [x] R21-T01 — label: embed provider `local` — `@huggingface/transformers` lazy in-process 임베딩 분기, 캐시는 dataDir 아래, 캐시 미스는 다운로드 없이 actionable 에러. 포인터: docs/design/R21-local-embed-consent.md §L1, §V. {solo}
- [x] R21-T02 — label: consent + auto-config — `enable_local_embedding` MCP 도구 + `setup:local-embed` CLI가 공유 setup 함수로 안내→명시 동의→다운로드→스모크 임베드→settings.json 자동 기록(부분 설정 금지). 포인터: docs/design/R21-local-embed-consent.md §L2, §V. {solo}
- [x] R21-T03 — label: 미설정 UX — embed 의존 MCP 도구의 raw 연결 에러를 활성화 안내 에러로 교체 + status에 embed provider 상태 한 줄. 포인터: docs/design/R21-local-embed-consent.md §L3. {solo}
- [x] R21-T04 — label: README standalone zero-config 흐름·hook ceiling·provider 선택 기준 문서화(docs only). 포인터: docs/design/R21-local-embed-consent.md §L4. {touches: README.md}

### R22 — tgz 배포 패키징 (registry 비공개)

- [x] R22-T01 — label: pack 규격 — `prepack`(빌드)+`files` 화이트리스트+`npm run dist` 별칭, offline 게이트에 pack dry-run 단언(bin 실존·개인 데이터/docs 미포함), `private: true`는 publish 가드로 유지. 포인터: docs/design/R22-tgz-distribution.md §P1, §V. {solo}
- [x] R22-T02 — label: 추출 env-less fallback 공개화 — `ornith:9b`→`qwen3:8b` 4표면+verify 단언 한 세트 교체. 포인터: docs/design/R22-tgz-distribution.md §P2. 핵심: 단일-기본값 불변은 docs/knowledge/installer-mcp-env-must-match-loadconfig-defaults.md. {solo}
- [x] R22-T03 — label: README tgz 설치 흐름(dist→전달→`npm i -g`→MCP 등록) 문서화(docs only). 포인터: docs/design/R22-tgz-distribution.md §P3. {touches: README.md}

﻿### MMACP1 — Actor control learning peer

- [x] MMACP1-T01 — [authenticated handshake와 durable bundle ingest/dedup 및 exact receipt를 구현한다](../plans/2026-07-27-001-actor-control-learning-peer-plan.md) §MM-UP1 {solo}
- [x] MMACP1-T02 — [bundle-only extraction과 persistent lesson lifecycle/backlog/decision을 구현한다](../plans/2026-07-27-001-actor-control-learning-peer-plan.md) §MM-UP2 {solo}
- [x] MMACP1-T03 — [promoted recall snapshot과 exact use attribution 및 rivalry lineage를 구현한다](../plans/2026-07-27-001-actor-control-learning-peer-plan.md) §MM-UP3 {solo}
