---
title: Repository Improvement Design
type: refactor
date: 2026-07-10
execution: code
reviewed_commit: ee36c5d
---

# Repository Improvement Design

## 1. Executive Summary

이 리포지토리는 Codex, Claude, opencode 같은 에이전트 하네스의 이벤트를 로컬 JSONL 증거로 보존하고, Ollama로 후보를 추출한 뒤 명시적으로 승격된 memory만 미래 작업에 recall하는 개인용 MCP 서버다.
현재 구현은 `hook`의 fail-open 수집, `candidate → validated → promoted` 신뢰 상태, lazy drain, crash-aware JSONL 저장, repo knowledge recall, CLI 상태·평가 도구까지 갖춘 성숙한 로컬 시스템이다.
가장 시급한 문제는 구조가 아니라 데이터 경계다. `data.pre-dogfood-backup-20260702/`의 실제 memory/session/checkpoint 데이터가 여전히 git에 추적되고 있으며 그 도입 commit은 로컬 `origin/main` history의 조상이다.
두 번째는 선언된 `local-only` 및 시간 예산과 실제 경계의 차이다. 원격 `OLLAMA_HOST`는 경고만 내고 허용되며, 3초 hook 예산은 최대 35초의 store lock 대기를 포함하지 않는다.
세 번째는 drain의 `drainBudget`이 LLM generate 횟수만 세어 후보별 embedding 비용과 `process_pending`의 전체 반복 시간을 제한하지 못한다는 점이다.
네 번째는 opencode 플러그인이 MCP 설정에만 지정된 env를 볼 수 없어 non-default 설정에서 hook과 서버가 서로 다른 store/model을 사용할 수 있다는 점이다.
개선은 JSONL을 데이터베이스로 교체하거나 프레임워크를 추가하는 방식이 아니라, 기존 경계를 유지한 채 보안 가드·deadline·입력 정규화·durable evaluation label·작은 테스트 seam을 추가하는 순서로 진행해야 한다.

가장 중요한 개선 방향은 다음 다섯 가지다.

- git에 추적된 개인 데이터와 history 노출을 먼저 격리하고 재발 방지 gate를 추가한다.
- `local-only`, hook deadline, MCP tool timeout을 문서가 아니라 실행 가능한 contract로 만든다.
- opencode와 MCP가 하나의 설정 source를 사용하도록 설치·운영 경계를 단순화한다.
- `MemoryStore`의 현재 façade는 유지하되, 영속성·drain의 회귀 contract를 고정한 뒤 필요한 seam만 점진적으로 분리한다.
- offline evaluation, status, 문서가 동일한 durable signal을 읽도록 관측 데이터 수명을 정리한다.

---

## 2. Current Architecture

### 주요 디렉터리 구조

| 경로 | 역할 |
| --- | --- |
| `src/` | MCP 서버, hook, JSONL store, extraction, recall, 상태 CLI, offline 평가 도구 |
| `scripts/` | offline/integration 검증과 Codex plugin installer |
| `hooks/` | Codex hook template와 pointer/echo contract 문서 |
| `integrations/opencode/` | opencode runtime이 직접 로드하는 plugin template |
| `docs/design/` | R3–R17 설계 round의 요구사항과 acceptance |
| `docs/decisions/` | 미래 변경이 따라야 하는 architecture decision |
| `docs/knowledge/` | 구현 함정과 재사용 가능한 교훈 |
| `docs/reviews/` | 과거 구조·구현 review |
| `docs/plans/` | 요구사항 및 감사·개선 계획 |
| `.codex-plugin/`, `.mcp.json` | plugin manifest와 MCP server template |

### 핵심 파일과 역할

- `src/index.ts`: MCP transport와 tool/resource 등록을 소유한다. `start_task`, `finish_task`, `remember`, `recall`, lifecycle transition, `process_pending`, Graphify 도구를 `MemoryStore`에 연결한다.
- `src/hook.ts`: event당 실행되는 fail-open process다. payload를 sanitize해 기록하고, `UserPromptSubmit`에서만 promoted memory와 repo knowledge를 recall해 context pointer를 출력한다.
- `src/store.ts`: 2,193줄의 façade로 JSONL persistence, session lifecycle, recall, state transition, lazy drain, echo credit, rotation, compaction, lock을 함께 소유한다.
- `src/extraction.ts`: context trimming, candidate normalization, conflict/correction 판정, ranking boost 같은 순수 로직을 분리한다.
- `src/checkpoints.ts`: checkpoint 판정, event text 추출, recall context/pointer/echo artifact 생성을 소유한다.
- `src/knowledge.ts`: `docs/knowledge/*.md` summary index, worktree identity, ranking, incremental embedding cache를 소유한다.
- `src/integrations.ts`: Obsidian/repo Markdown mirror와 Graphify JSON export를 만든다. 이 산출물은 source of truth가 아니다.
- `src/config.ts`: env를 `AppConfig`로 해석하고 숫자 범위 및 hook mode를 검증한다.
- `src/ollama.ts`: `/api/embed`, legacy `/api/embeddings`, `/api/generate` 호출과 timeout/retryable 분류를 소유한다.
- `src/status.ts`: store를 변경하지 않는 live/snapshot 상태 화면이다.
- `src/drain.ts`: relay나 operator가 호출할 수 있는 full drain CLI다.
- `src/label-export.ts`, `src/replay.ts`, `src/propose.ts`: serving path와 분리된 recall 평가·제안 pipeline이다.
- `scripts/verify-offline.mjs`, `scripts/verify.mjs`: 각각 110개, 63개 이름 있는 검증 step을 가진 custom test harness다.

### 주요 실행 흐름

```mermaid
flowchart TB
  H["Harness: Codex / Claude / opencode"] --> HK["src/hook.ts"]
  HK --> S["sanitizeEventPayload"]
  S --> E["hook-events.jsonl"]
  HK --> C["checkpoints.jsonl"]
  HK --> R["promoted memory + repo knowledge recall"]
  R --> P["context/<nonce>.md pointer"]
  P --> H
  H --> X["echo/<nonce> or Stop payload"]
  M["MCP tools in src/index.ts"] --> ST["MemoryStore"]
  CLI["drain / status / eval CLIs"] --> ST
  ST --> D["lazy drain: extract + correction + credit"]
  D --> E
  D --> C
  D --> CA["candidates.jsonl"]
  ST --> MM["memories.jsonl + promoted sidecar"]
  ST --> SS["sessions.jsonl + pipeline-state.json"]
  MM --> V["Obsidian / repo notes / Graphify derived views"]
  X --> D
```

사용 시나리오는 세 가지로 재구성된다.

1. Harness event capture: hook이 모든 이벤트를 짧게 기록하고 prompt 시 recall pointer를 주입한다.
2. Agent-owned memory lifecycle: agent가 `start_task`/`finish_task`를 호출하고 durable learning은 `remember`로 candidate를 만든 뒤 human/agent evidence review를 거쳐 validate/promote한다.
3. Deferred derivation and operations: MCP entry tool 또는 `npm run drain`이 checkpoint backlog를 처리하고, `npm run status`와 offline replay가 운영·품질 signal을 읽는다.

### 데이터 저장 방식

| 데이터 | 파일 | 쓰기 성격 | 소비자 |
| --- | --- | --- | --- |
| Raw evidence | `hook-events.jsonl`, archive | append-only, sanitize 후 기록 | drain, status, label export |
| Derivation queue | `checkpoints.jsonl`, archive | append-only marker | drain |
| Durable registry | `memories.jsonl` | append 및 atomic rewrite | recall, stats, graph |
| Recall hot cache | `memories.promoted.jsonl` | atomic derived sidecar | recall |
| Session state | `sessions.jsonl` | append 및 atomic rewrite | lifecycle/usefulness |
| Candidate review | `candidates.jsonl`, archive | append 및 stamp/rotation | review/accept |
| Drain progress | `pipeline-state.json` | atomic rewrite + fsync | idempotent drain |
| Repo knowledge cache | `knowledge/*.json` | lock-guarded atomic RMW | hook recall |
| Diagnostics | `hook-errors.jsonl`, `candidate-errors.jsonl`, `corrupt-lines.jsonl` | bounded append/rewrite | status/operator |
| Pull injection | `context/<nonce>.md`, `echo/<nonce>` | short-lived file protocol | worker/drain |
| Derived mirrors | Obsidian, repo `.memory/agent`, Graphify JSON | best-effort view | human/Graphify |

### 외부 서비스/API/CLI 의존성

- Node.js 20+와 filesystem/process APIs.
- `@modelcontextprotocol/sdk` 1.29.0과 `zod` 3.25.76.
- Ollama HTTP API와 `nomic-embed-text`, configured extraction model.
- Optional `graphify` CLI, `uv` 또는 Python/pip installer path.
- Optional `nvidia-smi` for status display.
- Codex hook/plugin contract와 opencode `@opencode-ai/plugin` runtime type.
- Optional Obsidian vault와 repo-local Graphify notes.

### 상태가 생성되고 변경되는 위치

- Memory creation: `MemoryStore.remember`, `MemoryStore.record`, `MemoryStore.finishTask`, `MemoryStore.extractFromCheckpoint`, `MemoryStore.acceptCandidate`.
- Trust transition: `MemoryStore.transitionMemory`와 `allowedTransitions`가 유일한 upward promotion gate다.
- Candidate state: `stampCandidateValidated`, `acceptCandidate`, compaction/rotation.
- Session state: `startTask`, `finishTask`, `registerRecalls`.
- Usefulness/archive state: `markSuccessfulUse`, `markContradicted`, `scanCorrection`, `creditWindowEcho`.
- Drain state: `readPipelineState`, `writePipelineState`, `rotatePending`.
- Knowledge counters: `recordKnowledgeEcho`, `updateKnowledgeIndex`.

---

## 3. Strengths

- 신뢰 상태가 구조적으로 보수적이다. `src/types.ts`의 `MemoryInput.state`는 `candidate | validated`만 허용하고, `src/store.ts`의 `allowedTransitions`는 `validated → promoted`만 upward path로 둔다.
- recall 경계가 명확하다. `MemoryStore.search`와 `expandRelated`는 promoted-only sidecar를 읽고, embedding version/dimension mismatch를 제외한다.
- hook과 derivation이 분리되어 있다. `src/hook.ts`는 event append와 prompt recall만 수행하고, LLM candidate extraction은 `MemoryStore.drainPending`으로 지연된다.
- crash와 corruption을 고려했다. `MemoryStore.atomicWrite`, `appendLineSynced`, lock ownership, stale lock reclaim, corrupt-line quarantine, archive-first rotation 순서가 코드와 knowledge 문서에 고정돼 있다.
- retryable과 poison failure가 구분된다. `src/ollama.ts`의 `OllamaError.retryable`과 drain offset 정책은 daemon outage에서 evidence window를 잃지 않게 한다.
- prompt/data 경계가 상세하다. `src/sanitize.ts`는 크기 제한, credential-shaped key suffix, PEM/URL/JWT/GitHub/AWS token masking을 모든 hook payload에 적용한다.
- repo knowledge가 source-of-truth 경계를 보존한다. `src/knowledge.ts`는 summary와 embedding만 cache하고 worker에게 파일을 읽으라고 지시하며, worktree를 main root identity로 수렴시킨다.
- derived integration failure가 source-of-truth write를 rollback하지 않는다. `src/integrations.ts`의 Obsidian/repo/Graphify write는 `MemoryStore`에서 log-and-swallow 된다.
- 테스트가 단순 happy path를 넘는다. 두 verify script는 stale lock, Windows rename, retryable drain, interleaved stream, correction ambiguity, hook hang, sidecar freshness, archive rotation, ranking identity를 직접 고정한다.
- 운영 surface가 이미 존재한다. `src/status.ts`, `src/drain.ts`, `src/label-export.ts`, `src/replay.ts`, `src/propose.ts`는 serving path와 분리된 진단·배수·평가 기능을 제공한다.
- 설계 지식의 위치가 명확하다. `Overview.md`, `docs/decisions/README.md`, `docs/knowledge/README.md`가 목표 상태, 강제 contract, 재사용 교훈을 구분한다.

---

## 4. Problems and Risks

### P1. 개인 memory store backup이 git과 `origin/main` history에 남아 있다

- Evidence: `git ls-files`는 `data.pre-dogfood-backup-20260702/checkpoints.jsonl`, `memories.jsonl`, `sessions.jsonl`, Graphify JSON을 추적 중이라고 반환한다. 이 파일을 추가한 `359403a`는 로컬 `origin/main`의 조상이다. `.gitignore`의 `data.*/`는 이미 추적된 파일을 제거하지 않는다. `docs/plans/2026-07-04-audit-milestones.md`의 A1-T01은 제거를 요구하지만 `Overview.md`는 A1–A8이 완료됐다고 기록한다.
- Why it matters: 이 시스템의 raw/memory data에는 prompt, session, task, repository path, 잠재적 credential 흔적이 들어갈 수 있다. secret masking은 best-effort일 뿐 history 노출을 되돌리지 못한다.
- Impact: remote clone 또는 공유 history를 통해 개인 데이터가 장기 노출될 수 있다. 새 commit에서 삭제해도 기존 history에는 남는다.
- Severity: Critical
- Confidence: High

### P2. `local-only` 원칙이 실행 경계가 아니라 경고에 그친다

- Evidence: `Overview.md`는 외부 전송이 없다고 선언하지만 `src/config.ts`의 `ollamaHost()`는 non-loopback host를 허용하고 stderr warning만 출력한다. `integrations/opencode/plugin.ts`와 hook template은 stderr를 무시하거나 사용자에게 확실히 전달하지 않는다.
- Why it matters: `embedText`와 `generateJson`은 memory text, prompt window, tool context를 configured host로 보낸다.
- Impact: 잘못된 env 또는 LAN/remote endpoint 설정 하나로 데이터가 장비 밖으로 나가도 동작은 계속된다.
- Severity: High
- Confidence: High

### P3. 3초 hook 예산이 store lock 대기를 포함하지 않는다

- Evidence: `src/hook.ts`는 `RECALL_BUDGET_MS = 3000`을 선언하지만 `store.appendRawEvent()`를 먼저 await한다. `MemoryStore.withLock()`은 최대 35초를 기다릴 수 있다. opencode `fireWithStdout()`의 timeout도 10초다.
- Why it matters: fail-open latency contract가 Ollama recall에는 적용되지만 가장 먼저 수행되는 evidence append에는 적용되지 않는다.
- Impact: stale/contended `.write.lock` 하나가 prompt 제출을 10–35초 지연시키고, harness가 hook process를 강제 종료해 event와 recall을 모두 잃을 수 있다.
- Severity: High
- Confidence: High

### P4. Drain budget이 실제 wall-clock 비용과 MCP timeout을 제한하지 못한다

- Evidence: `MemoryStore.runDrain()`의 `remaining`은 generate/correction 호출만 센다. `extractFromCheckpoint()`는 후보당 `embedText`를 순차 호출하며 candidate cap은 10이다. 기본 generate timeout은 60초, embed timeout은 15초, `.mcp.json`의 tool timeout은 120초다. `startTask`, `finishTask`, `begin_turn`은 drain을 await하고 `process_pending`은 `drainAll()`로 budget-exhausted round를 끝까지 반복한다.
- Why it matters: configured budget 숫자가 실제 응답시간 상한이라는 주석과 운영 기대를 충족하지 않는다.
- Impact: 느린 로컬 hardware나 backlog에서 lifecycle tool이 timeout되고, session close/recall이 실패하거나 retry backlog가 커질 수 있다.
- Severity: High
- Confidence: High

### P5. opencode hook과 MCP server의 설정 parity가 보장되지 않는다

- Evidence: `integrations/opencode/plugin.ts`의 `spawn()`은 parent ambient env를 상속한다. README는 opencode MCP config에 별도 env를 넣을 수 있다고 안내한다. MCP process에만 설정된 `MEMORY_MANAGER_DATA_DIR`/`OLLAMA_*`는 plugin이 띄운 hook에 전달되지 않는다. `docs/design/R17-opencode-plugin-parity.md`의 S2 acceptance와 현재 코드가 불일치한다.
- Why it matters: hook과 server가 서로 다른 evidence store/model을 사용하면 recall은 비고 drain은 다른 파일을 처리한다.
- Impact: event는 기록되는데 MCP에서 보이지 않거나, model/threshold 차이로 재현 불가능한 동작이 생긴다.
- Severity: High
- Confidence: High

### P6. 구조적으로 손상된 memory row는 전체 store read를 깨뜨릴 수 있다

- Evidence: `MemoryStore.parseLines()`는 JSON syntax 오류만 quarantine한다. `normalizeStoredSession`과 `normalizeStoredCandidate`는 필수 필드를 보정하지만 `normalizeStoredMemory`의 modern row branch는 raw 값을 넓게 신뢰한다. `MemoryStore.list()`는 `occurredAt.localeCompare()`를 바로 호출한다.
- Why it matters: syntactically valid하지만 필드가 누락된 legacy/manual/partial row는 corrupt-line 보호를 통과한다.
- Impact: `list`, `search`, `stats`, graph export와 대부분의 MCP tool이 같은 TypeError로 중단될 수 있다.
- Severity: Medium
- Confidence: High

### P7. promoted sidecar 실패 로깅이 non-reentrant write lock을 다시 획득한다

- Evidence: `writeMemories()`는 write lock 안에서 `writePromotedSidecar()`를 호출한다. sidecar atomic write가 실패하면 `writePromotedSidecar()`는 `logMirrorError()` → `logStoreError()` → `withLock()`을 await한다. `.write.lock`은 non-reentrant이며 timeout은 35초다.
- Why it matters: 성능 cache 실패는 source-of-truth write를 막지 않아야 하지만 error path가 같은 lock을 재진입한다.
- Impact: sidecar write 장애 시 이미 성공한 memory mutation이 최대 35초 지연되고 호출자가 timeout될 수 있다.
- Severity: Medium
- Confidence: High

### P8. Raw evidence의 power-loss durability 수준이 핵심 원칙보다 약하다

- Evidence: `appendMemory`/`appendSession`은 `appendLineSynced()`로 fsync하지만 `appendRawEvent()`의 event/checkpoint append는 `appendFile()`만 사용한다. event와 checkpoint는 한 lock section에 있지만 서로 다른 파일에 순차 기록된다.
- Why it matters: `Overview.md`는 raw event를 evidence source of truth로 선언한다. 현재 구현은 process concurrency와 torn rewrite에는 강하지만 OS cache가 flush되기 전 power loss까지는 보장하지 않는다.
- Impact: 마지막 turn의 evidence 또는 checkpoint marker가 유실되어 candidate extraction이 누락될 수 있다.
- Severity: Medium
- Confidence: High

### P9. Offline label export가 이미 소비된 echo signal을 재구성하지 못한다

- Evidence: `src/label-export.ts`는 `echo/<nonce>`에 남아 있는 파일만 읽는다. `MemoryStore.creditWindowEcho()`는 credit/veto 후 echo/context 파일을 삭제한다. durable `knowledge-echo` McpRecall event의 `knowledgeHits`/`knowledgeMisses`와 knowledge index counters는 `joinLabels()`가 사용하지 않는다.
- Why it matters: label export는 과거 session의 평가 artifact를 만드는 도구인데 정상 drain이 signal source를 먼저 삭제한다.
- Impact: 실제 usage data가 있어도 `effectiveSample = 0` 또는 insufficient sample로 진단될 수 있고 ranking proposal이 영구적으로 굶는다.
- Severity: Medium
- Confidence: High

### P10. Derived Markdown mirror의 YAML scalar가 안전하게 직렬화되지 않는다

- Evidence: `src/integrations.ts`는 `project`, `harness`, `source`, tag와 일부 값들을 quoting 없이 frontmatter에 삽입한다. MCP schema는 이 필드의 줄바꿈이나 YAML punctuation을 금지하지 않는다. `correctionNote`만 `JSON.stringify`를 사용한다.
- Why it matters: caller-controlled newline/colon 값이 derived note의 frontmatter 구조를 바꿀 수 있다.
- Impact: Obsidian/Graphify가 잘못된 state/tag/source를 읽거나, derived graph가 agent context를 오염시킬 수 있다. primary JSONL은 안전해도 mirror 신뢰도가 무너진다.
- Severity: Medium
- Confidence: High

### P11. 테스트는 넓지만 monolithic하고 integration template/CI 경계가 비어 있다

- Evidence: `scripts/verify-offline.mjs`와 `scripts/verify.mjs`는 각각 약 2,900줄이며 custom sequential runner를 사용한다. `integrations/opencode/plugin.ts`는 tsconfig와 두 gate 밖에 있고 R17은 manual smoke만 요구한다. repository에는 CI workflow가 없다.
- Why it matters: 작은 변경도 거대한 shared test file을 건드리고, platform-specific template drift가 local manual verification에 의존한다.
- Impact: opencode parity 같은 integration defect가 “완료” 문서 뒤에 남고, Windows/Unix 차이가 commit 전에 일관되게 검증되지 않는다.
- Severity: Medium
- Confidence: High

### P12. MCP query/session 입력 budget이 memory 입력만큼 일관되지 않다

- Evidence: `src/schemas.ts`의 memory/failure 입력은 길이와 배열 cap을 갖지만 `src/index.ts`의 `begin_turn`, `recall`, `self_reflect`, `start_task` task/query/tags는 일부 `min(1)`만 있고 상한이 없다. `startTask()`는 task를 session JSONL에 그대로 저장하고 recall/logging/embedding에 사용한다.
- Why it matters: 같은 trust boundary에서 입력 크기 정책이 tool마다 다르면 storage, embedding, log 비용을 예측할 수 없다.
- Impact: 비정상적으로 큰 task/query/tag가 latency, file growth, prompt 비용을 키우고 tool별 API 사용성이 달라진다.
- Severity: Medium
- Confidence: High

---

## 5. Improvement Themes

### 데이터·보안 경계 강제

- 현재 문제: 민감한 backup이 tracked history에 남고 remote Ollama가 경고만으로 허용되며 mirror scalar가 구조를 바꿀 수 있다.
- 목표 상태: private data는 git index/history gate를 통과할 수 없고, non-loopback Ollama는 명시 opt-in 없이는 시작되지 않으며, derived view는 구조적으로 안전하게 직렬화된다.
- 핵심 설계 결정: `.gitignore`가 아니라 `git ls-files` 기반 검증을 재발 방지 gate로 둔다. remote endpoint는 `SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true` 같은 명시적 override가 있을 때만 허용한다. YAML scalar는 공통 quoting helper 하나로 쓴다.
- 대안과 트레이드오프: remote Ollama를 완전히 금지하면 LAN GPU 사용자를 깨뜨린다. 명시 opt-in은 기능을 유지하면서 accidental exfiltration을 막는다.
- 하지 않을 것: secret scanner가 모든 credential을 완벽히 찾는다고 가정하지 않는다. primary 방어는 민감 파일 미추적과 local endpoint 강제다.

### 시간 예산과 backpressure 정합

- 현재 문제: hook과 drain의 명목 budget이 lock wait, candidate embedding, full drain loop를 포함하지 않는다.
- 목표 상태: 각 entrypoint가 하나의 absolute deadline을 공유하고, deadline 도달은 data loss 없는 partial progress와 명시적 stop reason으로 끝난다.
- 핵심 설계 결정: hook append와 recall에 동일 `deadlineAt`을 전달한다. interactive MCP entry는 bounded drain, `npm run drain`은 full drain을 소유한다. generate가 deadline 전에 끝나 candidate가 persist된 경우 남은 auto-validation은 `deferredCandidates`로 보고하고 checkpoint를 전진시킨다. generate 자체가 끝나지 않았으면 checkpoint를 pending으로 유지한다.
- 대안과 트레이드오프: 기본 timeout을 단순히 늘리면 느림을 숨길 뿐 lifecycle latency를 예측 가능하게 만들지 못한다. candidate embed batch는 추후 측정상 필요할 때만 고려한다.
- 하지 않을 것: hook 안에서 extraction을 수행하거나 background daemon을 추가하지 않는다.

### 영속성·복구 contract 명확화

- 현재 문제: JSON syntax는 복구하지만 structural corruption은 복구하지 못하고, sidecar error path가 lock을 재진입하며 raw evidence의 power-loss 보장이 불명확하다.
- 목표 상태: source-of-truth row는 read-normalize/skip/quarantine되고, cache/diagnostic failure는 lock 밖에서 처리되며, event durability 수준이 문서와 테스트로 고정된다.
- 핵심 설계 결정: `MemoryStore` lock scope를 바꾸기 전에 실패 characterization test를 추가한다. memory row는 최소 필수 필드를 검증하고 unaddressable row만 quarantine한다. checkpoint에서 evidence flush하는 비용을 측정해 per-event fsync 없이 turn-level durability를 강화한다.
- 대안과 트레이드오프: SQLite 교체는 transaction을 단순화하지만 migration과 운영 표면이 훨씬 커진다. 현재 scale에서는 JSONL 보강이 우선이다.
- 하지 않을 것: 측정 없이 storage engine을 교체하거나 모든 read/write를 repository abstraction으로 감싸지 않는다.

### Harness parity와 API 일관성

- 현재 문제: opencode MCP config와 spawned hook의 env source가 다를 수 있고 tool별 입력 cap이 다르다.
- 목표 상태: harness별 adapter는 event mapping만 소유하고 store/model config는 한 source에서 상속한다. 모든 agent-facing text 입력은 같은 budget 정책을 쓴다.
- 핵심 설계 결정: opencode는 persistent ambient env를 single source로 사용하고 MCP block의 중복 env를 제거하는 방향을 기본으로 한다. memory/failure schema의 기존 cap을 query/session schema에도 재사용한다.
- 대안과 트레이드오프: opencode 전용 installer가 두 config를 생성할 수 있지만 현재 한 template을 위해 installer framework를 추가하는 것은 과하다.
- 하지 않을 것: 각 harness에 별도 business logic이나 state machine을 복제하지 않는다.

### 테스트 가능성과 책임 경계

- 현재 문제: broad gate는 강하지만 두 giant script와 2,193줄 `MemoryStore`가 변경 충돌과 targeted execution을 어렵게 한다.
- 목표 상태: 기존 public façade와 gate command는 유지하면서 pure/IO contract test를 native `node:test` 단위로 점진 분리하고, lock/drain transaction boundary는 integration test로 보호한다.
- 핵심 설계 결정: 먼저 새 regression을 독립 test file로 추가한다. 기존 test를 한 번에 이동하지 않는다. `MemoryStore`는 façade로 남기고 pure normalization/serialization/deadline 계산부터 분리한다.
- 대안과 트레이드오프: Jest/Vitest 도입은 편하지만 새 dependency와 migration 비용이 없다시피 한 `node:test`보다 크다.
- 하지 않을 것: coverage 수치만 높이기 위한 mock hierarchy, interface-per-class, 전면 test rewrite를 하지 않는다.

### 관측·평가·문서 정합

- 현재 문제: status, memory_stats, label export가 서로 다른 signal을 보고, consumed echo는 평가에서 사라지며 완료 문서와 git reality가 어긋난다.
- 목표 상태: durable usage label이 한 번 기록되고 status/API/eval이 같은 snapshot을 읽는다. Overview의 “현재 위치”는 검증된 commit reality만 반영한다.
- 핵심 설계 결정: echo classification을 삭제 전 append-only label event로 남기고 export는 그 event를 읽는다. status와 `memory_stats`는 shared pipeline snapshot을 재사용한다. 문서 완료 선언에는 최소 검증 근거를 붙인다.
- 대안과 트레이드오프: 별도 telemetry backend는 필요 없다. 작은 `usage-labels.jsonl`을 기존 JSONL retention machinery로 관리하면 충분하다.
- 하지 않을 것: 외부 observability service, auto-tuning, 자동 proposal 적용을 도입하지 않는다.

---

## 6. Proposed Target Design

### 목표 아키텍처

현재의 “세 surface, 한 store”를 유지한다. 변경은 boundary contract를 강화하고 `MemoryStore` 내부의 순수 seam만 점진적으로 밖으로 이동한다.

```mermaid
flowchart TB
  A["Harness adapters"] --> B["Bounded hook adapter"]
  T["MCP tools"] --> F["MemoryStore façade"]
  O["Operator CLIs"] --> F
  B --> F
  F --> P["Persistence primitives: JSONL + lock + atomic write"]
  F --> Q["Drain coordinator with deadline"]
  Q --> X["Existing extraction/correction pure logic"]
  F --> K["Knowledge index"]
  F --> I["Derived integrations"]
  Q --> L["Durable usage-label event"]
  L --> E["Replay / proposal tools"]
  P --> S["Shared pipeline snapshot"]
  S --> T
  S --> O
```

### 모듈 구성과 책임 경계

| 모듈 | 목표 책임 | 경계 규칙 |
| --- | --- | --- |
| `src/hook.ts` | stdin, sanitize, bounded append, recall pointer output | absolute deadline 이후 fail-open; session/memory 생성 금지 |
| `src/index.ts` | MCP schema, tool response, user-visible errors | domain decision을 복제하지 않고 façade 호출 |
| `src/store.ts` | stable public façade와 transaction orchestration | 기존 public method 유지; lock scope가 보이는 곳 |
| `src/persistence.ts` (점진 도입) | atomic write, synced append, lock ownership, row quarantine | 새 repository pattern 없이 기존 private helper를 이동 |
| `src/pipeline.ts` (필요할 때만) | drain deadline/round coordination, durable progress | extraction/correction 판정은 `extraction.ts` 재사용 |
| `src/extraction.ts` | pure prompt budget, candidate/correction/ranking rules | filesystem/Ollama 호출 금지 |
| `src/checkpoints.ts` | event/checkpoint/pointer/echo pure protocol | harness adapter와 store가 공유 |
| `src/knowledge.ts` | repo knowledge cache와 ranking | repo Markdown이 source of truth |
| `src/integrations.ts` | YAML-safe derived views | failure는 primary mutation을 rollback하지 않음 |
| `src/status.ts` | shared snapshot rendering | read-only, no drain/lock/LLM |
| `src/label-export.ts` | durable usage-label join | ephemeral echo 파일에 의존하지 않음 |

`src/persistence.ts`와 `src/pipeline.ts`는 목표 이름이지 첫 작업에서 빈 abstraction으로 만들 대상이 아니다. P6/P7 또는 deadline 변경을 구현하면서 이동할 코드가 실제로 생길 때만 추출한다.

### 주요 인터페이스

방향을 고정하는 최소 contract는 다음 수준이면 충분하다.

```ts
type OperationBudget = { deadlineAt?: number };

type DrainStopReason =
  | "empty"
  | "retryable-failure"
  | "lock-held"
  | "deadline"
  | "error";

type PipelineSnapshot = {
  pendingCheckpoints: number;
  unconsumedEvents: number;
  deferredCandidates: number;
  failuresByType: Record<string, number>;
  lastStopReason?: DrainStopReason;
};
```

- `appendRawEvent`는 optional deadline을 받고 lock을 deadline 안에서만 기다린다.
- `drainPending`은 partial progress를 정상 결과로 반환하고 `deadline` stop을 구분한다.
- `drainAll`은 CLI에서 deadline 없이 반복할 수 있지만 MCP handler는 tool timeout보다 짧은 deadline을 전달한다.
- candidate JSONL이 이미 durable한 시점의 deadline은 checkpoint를 전진시키고 남은 candidate를 manual review 대상으로 남긴다. generate 중 deadline은 evidence window를 잃지 않도록 checkpoint를 전진시키지 않는다.
- query/session schemas는 `schemas.ts`의 shared text/list cap을 사용한다.
- config는 remote Ollama opt-in을 명시적으로 모델링한다.

### 데이터 모델

- 기존 `AgentMemory`, `MemoryCandidate`, `TaskSession` shape와 trust lifecycle은 유지한다.
- 별도 `usage-labels.jsonl`에 echo를 소비하기 직전 append-only classification record를 추가한다. 최소 필드는 stable `id`, `nonce`, `sessionId`, `cwd`, `servedIds`, `echoedIds`, `hits`, `misses`, `outcome`, `recordedAt`이다. 기본 retention은 `eventLogCap`과 같은 최근 record 수를 재사용한다.
- `candidate-errors.jsonl`의 새 record는 `type`, `severity`, `retryable`, `phase`, `message`, `occurredAt`을 일관되게 갖는다. 기존 row는 read-normalize한다.
- memory row read path는 필수 identifier/time/array 필드를 normalize하고 복구 불가능한 row는 `corrupt-lines.jsonl`에 reason과 함께 quarantine한다.
- primary JSONL, promoted sidecar, mirror의 source-of-truth 관계는 바꾸지 않는다.

### 상태 전이

```mermaid
stateDiagram-v2
  [*] --> candidate
  candidate --> validated: validate_memory / accepted extraction
  validated --> promoted: promote_memory
  candidate --> deprecated: deprecate
  validated --> deprecated: deprecate
  promoted --> deprecated: correction / deprecate
  promoted --> superseded: replace
  deprecated --> [*]
  superseded --> [*]
```

이 state machine은 변경하지 않는다. deadline, corruption, mirror failure는 memory trust state를 자동 상향시키지 않는다. extraction이 deadline에 멈추면 candidate는 persisted 상태로 남고 checkpoint progress는 해당 작업이 실제 완료된 범위까지만 전진한다.

### 에러 처리 정책

| 경계 | 정책 | 사용자/운영 signal |
| --- | --- | --- |
| Hook append/recall | deadline 내 best effort, fail-open | bounded `hook-errors.jsonl`; prompt는 계속 |
| Primary memory/session mutation | fail-closed | MCP `isError` 또는 thrown tool error |
| Retryable Ollama outage | offset 유지 | `retryable-failure`, status 경고 |
| Poison model/protocol output | candidate/error 보존 후 해당 item 전진 | failure count와 record |
| Cache/mirror/graph failure | primary commit 유지, lock 밖에서 log | degraded warning |
| Structural row corruption | normalize 가능하면 복구, 아니면 quarantine/skip | count와 source line reason |
| Remote Ollama without opt-in | startup/config error | actionable message, no request 전송 |

### 최소 threat model

| 위협 | 현실적인 경로 | 기본 완화 |
| --- | --- | --- |
| Git/history를 통한 개인 데이터 유출 | runtime JSONL/backup이 ignore 이전에 tracked되어 remote history에 남음 | tracked-path gate, repo 밖 backup, 공유 범위에 따른 rotation/history remediation |
| 잘못된 remote Ollama로 prompt/memory 전송 | `OLLAMA_HOST`가 non-loopback인데 warning이 보이지 않음 | non-loopback fail-closed + explicit opt-in + status 표시 |
| Agent context 또는 derived graph 오염 | newline/YAML/Markdown-shaped memory field가 mirror 구조를 위조 | frontmatter scalar quoting, promoted-only injection, untrusted prompt 경계 유지 |

### 테스트 전략

- Pure logic은 `node:test`와 fixture object로 검증한다.
- filesystem/lock/deadline은 temp directory와 child process로 검증한다.
- Ollama protocol은 현재 integration mock/live lane을 유지한다.
- opencode template은 transpile/smoke 가능한 범위와 실제 runtime manual smoke를 분리한다.
- 모든 새 behavior는 기존 `npm run verify:offline` 또는 `npm run verify` command에서 계속 실행되게 한다.

### 마이그레이션 전략

1. Security containment: tracked backup을 index에서 제거하고 공유 범위에 따라 credential rotation/history rewrite를 별도 승인으로 수행한다.
2. Contract pinning: hook lock deadline, drain wall-clock, malformed memory, sidecar failure, durable usage label의 실패 test를 먼저 추가한다.
3. Compatible behavior changes: remote Ollama opt-in, opencode config single source, bounded drain, YAML quoting을 기존 file format과 tool 이름을 유지한 채 배포한다.
4. Internal cleanup: green 이후 persistence/pipeline pure seam만 이동한다. JSONL schema나 MCP tool rename은 하지 않는다.

각 단계는 독립 rollback 가능해야 한다. history rewrite는 유일하게 coordination이 필요한 비가역적 운영 변경이므로 코드 PR과 분리하고 사람 승인을 받는다.

---

## 7. Implementation Plan

### T1. 개인 데이터 git 노출 격리와 재발 방지

- Goal: tracked backup을 현재 index에서 제거하고 history/credential 대응 범위를 확정한다.
- Files likely touched: `.gitignore`, `data.pre-dogfood-backup-20260702/**`의 tracking state, `scripts/verify-offline.mjs`, `docs/runbooks/recovery.md`.
- Required changes: 민감 backup을 repo 밖 안전한 위치로 보존한 뒤 tracking을 제거한다. `git ls-files` 기반 forbidden-path guard를 gate에 추가한다. `origin/main` 공유 여부를 기준으로 history rewrite와 secret rotation 절차를 문서화한다.
- Acceptance criteria: tracked `data*`/`.memory`/runtime JSONL이 0개이며 guard가 synthetic forbidden path를 검출한다. 현재 checkout과 clone에서 application source는 그대로 동작한다.
- Tests: offline repository hygiene test; clean clone inspection; secret rotation checklist review.
- Risks: history rewrite는 clone을 무효화하고 force update가 필요하다. backup 이동 중 데이터 유실 위험이 있다.
- Rollback plan: tracking 제거 전 encrypted/local backup의 checksum을 확인한다. history rewrite는 별도 승인 전 수행하지 않고, 실패 시 기존 remote ref를 보존한다.

### T2. `local-only` Ollama 경계 강제

- Goal: accidental remote endpoint로 memory/prompt가 전송되지 않게 한다.
- Files likely touched: `src/config.ts`, `scripts/install-codex-plugin.mjs`, `.mcp.json`, `.env.example`, `README.md`, `scripts/verify-offline.mjs`.
- Required changes: loopback 외 host는 outbound request 전에 기본 차단한다. Q2에서 remote Ollama를 지원하기로 정한 경우에만 별도 explicit opt-in을 추가하고, 지원하지 않기로 정하면 opt-in 경로 자체를 만들지 않는다. MCP/CLI는 actionable config error로 중단하고, hook은 같은 오류를 bounded local log로 남긴 뒤 exit 0으로 fail-open한다. 지원되는 opt-in이 생기면 installer와 generated MCP config에도 전달되게 하고 status signal을 유지한다.
- Acceptance criteria: localhost/IPv4/IPv6 loopback은 그대로 동작하고, remote host는 opt-in 없이 어떤 fetch도 시작하지 않는다.
- Tests: URL hostname matrix, malformed URL, opt-in migration case, hook/MCP startup error message.
- Risks: 현재 LAN Ollama 사용자는 breaking change를 겪는다.
- Rollback plan: 한 release 동안 warning-only compatibility mode를 제공하거나 explicit opt-in을 먼저 배포한 뒤 enforcement를 켠다.

### T3. Hook 전체 경로에 absolute deadline 적용

- Goal: raw event append와 recall을 합쳐 hook wall-clock 상한을 지킨다.
- Files likely touched: `src/hook.ts`, `src/store.ts`, `src/config.ts`, `scripts/verify-offline.mjs`, `scripts/verify.mjs`.
- Required changes: hook start에서 만든 `deadlineAt`을 stdin, lock acquire, append, recall/index에 전달한다. deadline lock miss 뒤에는 같은 store lock으로 진단을 쓰지 않고, 기존 bounded `hook-errors.jsonl` path만 best-effort로 사용한 뒤 정상 exit한다.
- Acceptance criteria: fresh lock, contended lock, stale lock, hanging Ollama 모두 configured budget 안에 exit하고 prompt를 막지 않는다.
- Tests: child process가 live `.write.lock`을 잡은 상태의 hook deadline regression; context pointer가 성공 시에만 출력되는 기존 test 유지.
- Risks: deadline miss에서 raw event 한 건을 잃을 수 있다.
- Rollback plan: deadline option을 hook 호출에만 적용하고 `MemoryStore` 기본 wait 동작은 유지한다.

### T4. Drain wall-clock budget과 MCP timeout 정합

- Goal: lifecycle tool과 `process_pending`이 client timeout 전에 정직한 partial result를 반환한다.
- Files likely touched: `src/store.ts`, `src/ollama.ts`, `src/index.ts`, `src/drain.ts`, `src/status.ts`, `scripts/verify-offline.mjs`, `scripts/verify.mjs`, `.mcp.json`.
- Required changes: absolute deadline을 generate와 candidate embedding에 전달한다. deadline stop과 `deferredCandidates`를 summary에 추가한다. MCP entry는 bounded, CLI full drain은 기존 semantics를 유지한다. generate deadline은 checkpoint pending, candidate persist 이후 validation deadline은 checkpoint advance로 구분한다.
- Acceptance criteria: worst-case synthetic 10-candidate window에서도 entry tool이 deadline을 넘지 않는다. generate가 끝나지 않은 evidence는 다음 drain에서 재시도되고, 이미 persist된 미검증 candidate는 중복 재추출 없이 review queue에 남는다.
- Tests: slow generate, slow per-candidate embed, deferred candidate count, backlog multi-round, CLI completion, MCP partial summary, retryable offset 유지.
- Risks: 자동 validation 수가 줄어 candidate review backlog가 늘 수 있다.
- Rollback plan: deadline 값만 보수적으로 늘릴 수 있게 하되 offset/state semantics는 되돌리지 않는다.

### T5. opencode 설정 source 단일화와 adapter contract 검증

- Goal: opencode hook과 MCP server가 항상 같은 store/model/config를 사용한다.
- Files likely touched: `integrations/opencode/plugin.ts`, `README.md`, `.env.example`, `docs/design/R17-opencode-plugin-parity.md`, `scripts/verify-offline.mjs` 또는 작은 template verifier.
- Required changes: Q4에서 config source를 확정한 뒤 한 source만 hook child와 MCP server에 동일하게 주입하고 MCP block의 중복 env 예시를 제거한다. 기본 권고는 persistent ambient env다. 기존 MCP-only override migration을 문서화한다. `sessionId` shadow와 fail-open serialization도 함께 고정한다.
- Acceptance criteria: non-default dataDir/model로 hook event와 MCP stats가 같은 store를 가리킨다. tool input serialization 실패가 opencode turn을 깨뜨리지 않는다.
- Tests: template transpile/syntax check, env parity fixture, session.created→dispose ID case, cyclic/unsupported tool output fail-open fixture; 실제 opencode manual smoke.
- Risks: 현재 opencode config에 env를 넣은 사용자는 persistent env로 옮겨야 한다.
- Rollback plan: 구 config를 읽으면 명시 warning을 내는 compatibility 기간을 두고 adapter event mapping은 변경하지 않는다.

### T6. Memory row 복구와 sidecar error-path lock 수정

- Goal: 한 개의 structurally malformed row 또는 sidecar IO failure가 전체 MCP를 멈추지 않게 한다.
- Files likely touched: `src/store.ts`, 선택적으로 `src/persistence.ts`, `scripts/verify-offline.mjs`.
- Required changes: memory 최소 shape를 read-normalize하고 복구 불가 row를 reason과 함께 quarantine한다. promoted sidecar error는 lock 밖에서 기록하거나 lock-free best-effort diagnostic으로 처리한다.
- Acceptance criteria: partial modern/legacy row가 list/search/stats를 crash시키지 않는다. sidecar write failure가 source-of-truth mutation을 35초 재진입 대기로 지연시키지 않는다.
- Tests: missing `occurredAt`, arrays, embedding fields, invalid kind/state fixture; injected sidecar rename failure와 elapsed-time assertion.
- Risks: 너무 관대한 normalization이 잘못된 row를 살릴 수 있다.
- Rollback plan: identifier와 timestamp를 복구할 수 없는 row는 skip/quarantine하는 보수 정책을 유지하고 원본 line을 삭제하지 않는다.

### T7. Raw evidence의 turn-level durability contract 고정

- Goal: hook latency를 해치지 않으면서 마지막 완료 turn의 evidence loss window를 줄인다.
- Files likely touched: `src/store.ts`, `src/checkpoints.ts`, `scripts/verify-offline.mjs`, `docs/decisions/`의 durability ADR.
- Required changes: per-event fsync 대신 Stop/PreCompact 같은 checkpoint boundary에서 event file과 marker를 flush하는 방안을 측정·채택한다. 보장 범위를 process-crash/power-loss로 구분해 기록한다.
- Acceptance criteria: checkpoint가 완료됐다고 보이는 경우 그 이전 event가 durable하다는 contract가 test와 ADR에 일치한다.
- Tests: injected fsync seam의 call order, event-before-marker order, checkpoint write failure, latency benchmark.
- Risks: Windows filesystem에서 fsync가 hook 종료 latency를 키울 수 있다.
- Rollback plan: 측정 threshold를 넘으면 기존 append 성능을 유지하고 power-loss ceiling을 명시적으로 문서화한다.

### T8. Durable usage label로 offline evaluation 복원

- Goal: 정상 drain 후에도 과거 hit/miss/outcome을 label export가 재구성하게 한다.
- Files likely touched: `src/store.ts`, `src/label-export.ts`, `src/replay.ts`, `src/types.ts` 또는 label type, `scripts/verify-offline.mjs`, `docs/design/R15-recall-replay-eval.md`.
- Required changes: echo 삭제 전에 `usage-labels.jsonl`에 stable id를 가진 classification record를 남긴다. exporter는 durable record를 우선하고 legacy surviving echo를 fallback으로 읽으며 id/nonce dedup한다. live label file은 `eventLogCap`과 같은 cap으로 bounded compaction한다.
- Acceptance criteria: echo file을 삭제한 뒤에도 동일 label artifact가 생성되고, veto/hit/miss가 중복 계상되지 않는다.
- Tests: drain→delete→export end-to-end fixture, crash between label append/echo delete, legacy artifact compatibility, replay identity.
- Risks: 새 label event가 raw log를 늘리고 rotation과 dedup을 요구한다.
- Rollback plan: exporter는 새 record가 없을 때 기존 echo path를 유지하고 serving/ranking path는 변경하지 않는다.

### T9. YAML-safe mirror와 MCP 입력 budget 통일

- Goal: derived view 구조 변조와 unbounded query/session input을 막는다.
- Files likely touched: `src/integrations.ts`, `src/schemas.ts`, `src/index.ts`, `scripts/verify-offline.mjs`, `scripts/verify.mjs`.
- Required changes: frontmatter scalar를 공통 YAML-safe quoting으로 직렬화한다. query/task/tag schema가 memory input과 같은 shared cap을 사용하게 한다.
- Acceptance criteria: newline, colon, quote, Unicode가 있는 값도 하나의 scalar로 round-trip한다. oversized query/task/tag는 MCP validation error로 거부된다.
- Tests: mirror parse fixture, forged `state:` newline regression, boundary length matrix, existing normal Unicode filename test.
- Risks: 기존 caller의 매우 긴 query가 거부될 수 있다.
- Rollback plan: cap은 현재 sanitize 상한과 맞추고, 필요하면 truncate가 아닌 명시 error를 유지해 silent behavior change를 피한다.

### T10. 테스트 파일 점진 분리와 cross-platform CI

- Goal: gate command를 유지하면서 targeted test와 Windows/Unix regression 검증을 가능하게 한다.
- Files likely touched: `scripts/verify*.mjs`, `scripts/verify-lib.mjs`, 새 `test/**/*.test.mjs`, CI workflow 또는 동등한 pipeline config, `package.json`.
- Required changes: 새 P1–P12 regression부터 native `node:test` 파일에 둔다. 기존 giant script는 한 번에 옮기지 않고 orchestration/integration lane으로 남긴다. offline lane을 Windows와 Linux에서 실행한다.
- Acceptance criteria: `npm run verify:offline`과 `npm run verify` 사용자 contract가 유지되고 domain test를 개별 실행할 수 있다.
- Tests: test discovery 자체, temp cleanup, ambient env isolation, Windows command/rename cases.
- Risks: test migration 중 중복 실행과 fixture drift가 생길 수 있다.
- Rollback plan: 기존 runner를 authoritative gate로 유지한 채 새 파일을 추가하고, 한 domain씩 옮긴 뒤에만 old block을 삭제한다.

### T11. `MemoryStore` 내부 seam과 운영 snapshot 정리

- Goal: behavior 변경 없이 persistence/pipeline 책임과 운영 signal을 읽기 쉽게 만든다.
- Files likely touched: `src/store.ts`, 필요 시 `src/persistence.ts`, `src/pipeline.ts`, `src/status.ts`, `src/index.ts`, `Overview.md`, `README.md`, `hooks/README.md`.
- Required changes: T3/T4/T6에서 이미 test-locked된 pure helper만 이동한다. `PipelineSnapshot`을 status와 `memory_stats`가 공유한다. Overview에 R16/R17과 실제 미해결 ceiling을 반영한다.
- Acceptance criteria: public MCP tool/CLI/file format이 유지되고 store의 lock/drain 핵심 흐름을 파일 경계로 추적할 수 있다. status와 stats의 backlog/error count가 일치한다.
- Tests: snapshot parity, existing full gates, before/after serialized fixture comparison.
- Risks: private method 이동이 lock scope나 error order를 바꿀 수 있다.
- Rollback plan: pure helper 이동만 작은 commit으로 하고 transaction orchestration은 `MemoryStore`에 남긴다.

### 의존성

- T1은 다른 모든 작업보다 우선하며 독립적으로 실행한다.
- T3과 T4는 deadline contract를 공유하지만 별도 review가 가능하다. T4가 T3의 store option을 재사용한다.
- T7은 Q5의 durability ceiling 결정과 T3의 hook latency budget이 선행되어야 한다.
- T6은 T11의 선행조건이다. lock/recovery behavior가 test로 고정되기 전에 파일을 나누지 않는다.
- T8은 T4와 독립적이지만 같은 drain path를 수정하므로 직렬화한다.
- T2의 remote opt-in/TLS branch는 Q2의 지원 범위 결정이 선행되어야 한다. fail-closed 기본값과 no-request test는 먼저 구현할 수 있다.
- T5는 Q4의 opencode config source 결정이 선행되어야 한다. 문서의 기본 권고는 persistent ambient env다.
- T10은 새 regression을 담는 기반이지만 기존 gate에 직접 test를 먼저 추가할 수 있으므로 T1–T9를 막지 않는다.
- T11은 T3, T4, T6, T8, T9가 green인 뒤 수행한다.

---

## 8. Test Plan

### 우선순위

1. P0 security: tracked runtime data guard, remote Ollama no-request, YAML frontmatter forgery.
2. P0 availability: hook lock deadline, drain wall-clock deadline, sidecar reentrant lock failure.
3. P1 correctness: opencode config parity, malformed memory normalization, durable usage label.
4. P2 maintainability: test split, snapshot parity, module move equivalence.

### Unit tests

- `normalizeStoredMemory`의 missing/unknown 필드 matrix.
- remote host/loopback/opt-in config resolution.
- YAML scalar quoting과 Unicode/colon/newline round-trip.
- `OperationBudget` remaining time 및 `deadline` stop reason 집계.
- durable usage label normalization/dedup/veto classification.
- query/session shared schema boundary.

### Integration tests

- live `.write.lock`을 잡은 child process와 hook의 bounded exit.
- slow generate + slow candidate embedding에서 partial drain offset이 정확히 유지되는지.
- source-of-truth write 성공 후 promoted sidecar rename 실패가 빠르게 degrade하는지.
- opencode non-default dataDir/model에서 hook event와 MCP stats가 동일 store를 가리키는지.
- drain이 echo를 소비·삭제한 뒤 label export와 replay identity가 유지되는지.

### Regression tests

- git tracked forbidden runtime path가 다시 들어오면 offline gate 실패.
- `candidate → promoted` 직접 전이 금지와 promoted-only recall.
- retryable Ollama failure에서 checkpoint offset 미전진.
- parallel harness stream의 checkpoint/echo binding.
- context pointer write-before-print, evidence-last ordering.
- current 110 offline/63 integration behavior의 command compatibility.

### Manual verification

- clean clone에서 install, Codex hook trust, prompt recall pointer, echo credit.
- opencode 수동 설치 후 `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop` payload와 store parity.
- `npm run status`에서 backlog, remote opt-in warning, deadline stop, error category가 이해 가능하게 보이는지.
- 실제 target hardware에서 Stop-boundary fsync와 drain deadline latency 측정.
- history remediation 후 새 clone에서 민감 backup이 checkout/history search에 남지 않는지 확인.

### Failure-path tests

- full disk/unwritable dataDir, corrupt pipeline-state, partial JSON row, stale/dead lock.
- Ollama connection refusal, 404 missing model, header/body stall, invalid JSON envelope.
- mirror path failure, Graphify missing, knowledge index transient read failure.
- hook deadline 중 lock miss, context write failure, evidence append failure.
- label append 성공 후 process crash, echo delete 전/후 retry.

### Migration tests

- legacy memory/session/candidate row를 current normalizer로 읽는다.
- old artifact without durable usage labels도 exporter가 surviving echo fallback으로 처리한다.
- 기존 opencode MCP-only env 사용자가 persistent env로 이동했을 때 store path가 보존된다.
- remote Ollama 사용자는 explicit opt-in 후 기존 endpoint를 계속 사용할 수 있다.
- 기존 promoted sidecar가 없거나 stale해도 full store fallback 결과가 동일하다.

---

## 9. Documentation Plan

| 문서 | 대상 독자 | 포함해야 할 내용 | 최신 상태 유지 방법 |
| --- | --- | --- | --- |
| `README.md` | 설치·사용자 | local-only 기본, remote opt-in, Codex/opencode config single source, verify/status/drain quickstart | config schema test와 install smoke가 문서 예시를 검증 |
| `Overview.md` | maintainer/architect | 실제 구현된 R16/R17, security/latency invariants, accepted ceilings, source-of-truth 관계 | release/round 완료 시 reviewed commit과 함께 갱신 |
| `hooks/README.md` | harness integrator | end-to-end hook deadline, lock miss fail-open, pointer/marker/echo binding, opencode parity | hook contract fixture와 용어를 공유 |
| `.env.example` | operator | 모든 env, remote opt-in, 각 budget과 timeout 관계, persistent env 요구 | `loadConfig`가 읽는 env 이름과 test에서 목록 대조 |
| `docs/runbooks/recovery.md` | operator/security responder | tracked-data incident, secret rotation, history rewrite 승인, corrupt row/lock/Ollama/backlog 복구 | 각 failure-path test가 runbook section을 가리킴 |
| `docs/decisions/` ADR | 미래 maintainer | remote Ollama 정책, raw evidence durability 수준, opencode config source | behavior 변경 PR에서 ADR 없이는 gate 완료로 보지 않음 |
| `docs/design/R15...`, `R17...` | feature maintainer | durable label source와 실제 opencode parity contract | 구현 acceptance와 current code를 한 PR에서 갱신 |

별도 “모든 것” 문서를 추가하지 않는다. README는 operator path, Overview는 architecture reality, runbook은 복구 절차만 소유한다.

---

## 10. Prioritized Roadmap

### Phase 1: 안정성/검증 기반

- 범위: Wave A는 T1–T5의 Critical/High security·deadline·parity 수정이다. Wave B는 T6–T9의 corruption, durability, durable label, input/mirror hardening이다.
- 기대 효과: 개인정보 노출 재발 방지, prompt/lifecycle latency 상한, store split 방지, single-row failure와 evaluation starvation 제거.
- 완료 조건: Wave A는 Critical/High 문제가 해소되고 데이터/history 대응 여부가 사람에게 승인되면 독립 완료한다. Phase 1 전체는 P0/P1 test와 Wave B behavior가 기존 gate에 들어가면 완료한다.

### Phase 2: 구조 개선

- 범위: T10의 test 분리와 T11의 test-locked pure seam 이동.
- 기대 효과: `MemoryStore`와 verify script의 변경 충돌 감소, targeted test 실행, lock/drain 책임 추적성 향상.
- 완료 조건: public API/file format 변화 없이 offline/integration gate가 green이고, 새 regression은 domain test file에 추가할 수 있다.

### Phase 3: 확장성/운영성 개선

- 범위: shared `PipelineSnapshot`, cross-platform CI, durable replay 운영, 문서/runbook 정합.
- 기대 효과: backlog/error/config drift가 status와 API에서 동일하게 보이고, ranking proposal이 실제 historic signal을 사용하며, Windows/Unix regression이 자동 검증된다.
- 완료 조건: status와 `memory_stats` parity, opencode/Codex smoke, replay sample gate가 durable labels로 동작하고 Overview가 reviewed commit reality와 일치한다.

---

## 11. Open Questions

### Q1. `origin/main` 또는 다른 remote가 누구와 공유되었는가?

- 왜 중요한가: tracked backup commit이 `origin/main` history에 있으므로 현재 파일 삭제만으로 노출을 끝낼 수 없다.
- 답에 따른 설계 변화: 개인 로컬 remote뿐이면 current index 제거와 local history 정리로 충분할 수 있다. 제3자 clone이 있으면 secret rotation, coordinated history rewrite, clone 폐기 안내가 필요하다.

### Q2. LAN/remote Ollama가 지원해야 하는 정식 use case인가?

- 왜 중요한가: local-only를 hard fail로 만들면 현재 remote GPU 사용자를 깨뜨릴 수 있다.
- 답에 따른 설계 변화: 비목표라면 non-loopback을 완전 차단한다. 지원 대상이면 explicit opt-in, TLS/network trust 경고, endpoint 표시를 contract로 둔다.

### Q3. Hook과 interactive MCP tool의 목표 p95/max latency는 얼마인가?

- 왜 중요한가: deadline 값과 후보 validation량은 target hardware에 따라 달라진다.
- 답에 따른 설계 변화: hook은 현재 3초를 hard max로 유지할 가능성이 높다. lifecycle tool은 freshness와 responsiveness 중 어느 쪽을 우선하는지에 따라 bounded drain 시간이 결정된다.

### Q4. opencode config의 단일 source를 persistent env로 확정해도 되는가?

- 왜 중요한가: installer 없이 MCP block과 plugin spawn env를 자동 동기화하는 간단한 방법이 없다.
- 답에 따른 설계 변화: persistent env가 허용되면 문서·warning 중심의 작은 수정이다. file-based config가 필요하면 opencode installer 또는 shared config loader가 별도 범위로 필요하다.

### Q5. Raw evidence는 power loss까지 보장해야 하는가?

- 왜 중요한가: per-event fsync는 hook latency를 키우지만 현재 “evidence first” 문구는 더 강한 보장으로 읽힌다.
- 답에 따른 설계 변화: power-loss 보장이 필요하면 checkpoint-boundary fsync를 도입한다. process-crash 내구성만 필요하면 현재 방식을 유지하고 ceiling을 명시한다.

### Q6. Recall label을 얼마나 오래 보존해야 하는가?

- 왜 중요한가: durable label event는 평가 가능성을 높이지만 raw archive 크기를 늘린다.
- 답에 따른 설계 변화: 기본 설계는 별도 `usage-labels.jsonl`을 `eventLogCap`과 같은 record cap으로 유지한다. 장기 비교가 필요하면 이 cap만 독립 config로 승격하고 file format은 유지한다.

### Q7. CI를 실행할 수 있는 hosted runner가 있는가?

- 왜 중요한가: Windows-specific rename/cmd behavior는 한 OS의 local gate만으로 보장하기 어렵다.
- 답에 따른 설계 변화: hosted CI가 있으면 Windows/Linux offline matrix를 추가한다. 없으면 relay가 두 로컬 환경에서 gate를 실행하는 운영 contract가 필요하다.

---

## 12. Final Recommendation

가장 먼저 해야 할 일은 다음 세 가지다.

1. **Tracked personal backup을 즉시 격리하고 exposure scope를 확인한다.** 이미 `origin/main` history에 포함된 사실은 코드 품질 문제보다 우선한다. 새 기능이나 refactor 전에 재발 gate, secret rotation 판단, history remediation 승인이 필요하다.
2. **Hook과 drain의 실제 wall-clock contract를 test로 고정한다.** 현재 3초/`drainBudget` 표기는 lock과 candidate embedding을 포함하지 않아 사용자 turn과 lifecycle tool을 멈출 수 있다. deadline을 먼저 고정해야 이후 구조 분리가 안전하다.
3. **`local-only`와 opencode config parity를 실행 가능한 경계로 만든다.** remote Ollama explicit opt-in과 persistent env single source를 정하면 accidental exfiltration과 split store를 동시에 줄일 수 있다.

이 세 가지가 끝난 뒤에만 `MemoryStore`와 test harness 분리를 시작하는 것이 맞다. 현재 architecture의 핵심 상태 모델과 JSONL 전략은 유지할 가치가 있으며, 대규모 storage/framework 교체는 측정된 한계가 생길 때까지 하지 않는 것이 가장 안전하고 작은 개선 경로다.
