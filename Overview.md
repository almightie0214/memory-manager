# Overview — Self Improvement Memory MCP 설계 전체상

> 이 문서는 AGENTS.md가 가리키는 **지향하는 최종 설계 전체상**이다. 현재 코드가 아니라 목표
> 상태를 서술하며, 현재 위치와의 차이는 맨 아래 [현재 위치](#현재-위치)에 둔다.
> 근거와 세부 요구사항: [docs/reviews/2026-07-02-memory-manager-design-review.md](docs/reviews/2026-07-02-memory-manager-design-review.md),
> [docs/design/R3-memory-trust-durability.md](docs/design/R3-memory-trust-durability.md),
> [docs/design/R4-memory-pipeline-retrieval.md](docs/design/R4-memory-pipeline-retrieval.md).

## 무엇을 하는 시스템인가

에이전트 세션들이 실제로 겪은 것(대화·도구 사용·실패)을 **증거로 보존**하고, 그중 재사용 가치가
검증된 것만 **보수적으로 승격**해 미래 작업의 컨텍스트로 **선별 주입**하는 로컬 메모리 레이어다.
임베딩·추출·분류 전부 로컬(Ollama)에서 돌고, 외부로 아무것도 내보내지 않는다 — non-loopback
`OLLAMA_HOST`는 명시 opt-in(`SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true`) 없이는 fail-closed다(R18-T02).

핵심 가치판단 (계획서의 product authority):
**약한 기억을 놓치는 것이 거짓 기억으로 미래 컨텍스트를 오염시키는 것보다 낫다.**

## 아키텍처 — 세 표면, 한 스토어

```
하네스(Codex/Claude/...) 이벤트
        │
        ▼
┌─ hook 러너 (이벤트당 프로세스, fail-open, 전 경로 3s 예산) ──┐
│    (예산은 lock 대기·append·recall 포함 — hookBudgetMs, T3)   │
│  · 모든 이벤트 sanitize(크기 캡) + secret 마스킹 후 append   │
│    (비-프롬프트 이벤트는 append만, 수십 ms)                  │
│  · Stop/PreCompact → checkpoint 마커만 추가                  │
│  · UserPromptSubmit → recall 결과(promoted memory ∪ 현재    │
│    프로젝트 repo-knowledge index)를 <dataDir>/context/ 파일로 │
│    쓰고 stdout엔 포인터 한 줄만 주입 — worker가 pull로 읽고   │
│    파일이 지시한 echo 경로에 사용 id를 남긴다(kn: id 포함)    │
│    (3s 예산 초과/실패 시 조용히 무출력, fail-open)            │
│  · LLM 파생 작업·세션 생성·memory 생성은 하지 않는다          │
└──────────────┬───────────────────────────────────────────────┘
               ▼ append-only
      hook-events.jsonl · checkpoints.jsonl        (증거 레이어)
               │
               ▼ lazy drain (MCP tool 호출 시 or process_pending)
┌─ MCP 서버 (상주, 유일한 파생-쓰기 주체) ────────────────────┐
│  · checkpoint window(같은 harness·cwd, 이전 checkpoint 이후) │
│    에서 local LLM으로 후보 추출 → 보수 게이트                │
│  · correction 힌트 스캔 → LLM 의도 분류 → 비파괴 정정        │
│  · 도구: start_task / finish_task / remember / record_failure │
│    recall / begin_turn / validate_memory / promote_memory     │
│    list_candidates / accept_candidate / process_pending ...   │
└──────────────┬───────────────────────────────────────────────┘
               ▼
   memories.jsonl · sessions.jsonl · candidates.jsonl  (레지스트리)
               │
               ▼ 미러 (파생물, 정본 아님)
        Obsidian 노트 · repo .memory/agent · Graphify JSON
```

스토어 계약: 모든 전체-재작성은 temp+rename **원자적**, 손상 라인은 격리하고 읽기는 계속,
read-modify-write는 전부 락 안, stale lock은 pid/age로 회수, Ollama 호출은 전부 타임아웃.

## 신뢰 모델 — 단일 승격 관문

```
                    (외부 생성은 전부 여기)
 remember / record_failure / finish_task ──▶ candidate
                                                │  validate_memory
                    자동 추출(보수 게이트) ──▶ validated
                                                │  promote_memory   ◀ 유일한 promoted 진입점
                                                ▼
                                            promoted  ──▶ deprecated / superseded
                                                ▲
                                     recall/주입은 promoted만
```

불변(invariant):

1. **외부 생성 경로는 state를 지정할 수 없다** — 전부 `candidate`로 태어난다.
2. **`promoted` 진입은 `transitionMemory`(validated→promoted) 단 하나다.** 자동 추출도
   `validated`까지만 올린다.
3. **recall·주입은 `promoted`만 본다** — 의미 검색과 그래프 확장 모두.
4. **correction은 강등만 한다** — 상향은 명시 validate/promote 경유. 원본 내용은 덮어쓰지
   않고(`correctionNote` 주석), 대상은 top-1, 동점이면 상태 변경 없이 리뷰 마킹만.
5. 후보는 전부 memory id로 **항행 가능**하다 — 게이트 탈락 후보도 `accept_candidate`로
   구제할 수 있고, `list_candidates`는 다음 행동(승격 호출)까지 알려준다.

## 회수(주입) 품질

- 유사도 threshold를 넘는 것만 반환하고, **관련성(score) 우선** 정렬에 importance·usefulness는
  부스트 계수, `archiveCandidate`(모순·정정 마킹)는 페널티로만 작용한다.
- 그래프 확장은 tag/project/RELATED_TO 경로만 쓰고 kind/harness 허브 노드는 건너뛴다.
- `begin_turn`/`start_task` 응답은 memory id를 포함하고, 에이전트가 `finish_task(usedMemoryIds)`
  로 되돌려주면 usefulness가 올라간다 — 랭킹은 시간 경과가 아니라 나중 **사용 증거**(usefulness)를
  따른다(시간 기반 decay는 비목표, 아래 참조).
- recall은 두 corpus를 합집합으로 낸다: cross-project `promoted` memory와, **현재 프로젝트의
  repo-knowledge index**(hook이 `docs/knowledge/*.md` summary를 프로젝트별로 임베드해 유지). 후자는
  주입 컨텍스트에 `## Repo Knowledge` 섹션으로 렌더되고 id는 `kn:<path>` prefix를 쓴다. 사용/미스는
  Usage Echo에 `kn:` id로 되돌려주며(miss 채널 포함), hit/miss가 프로젝트별 index의
  use/miss 카운터로 반영된다.

## 채널 경계 (AGENTS.md와 맞물림)

| 무엇 | 정본 채널 |
|---|---|
| 이 레포의 교훈·환경 함정·버그 근본원인 | `docs/knowledge/<slug>.md` (relay 학습 메뉴가 읽는 유일한 채널) |
| 미래 태스크가 따라야 하는 계약·결정 | `docs/decisions/` (ADR) |
| 레포를 넘어 재사용되는 개인 기억 — 사용자 선호, 도구 동작, 하네스 함정 | 이 MCP (`remember`) |

MCP memory는 **advisory hint**다: 레포 문서·코드와 충돌하면 레포가 이긴다. 프로젝트 계약을
MCP에만 저장하지 않는다.

## 설계 원칙 요약

1. **Evidence first** — raw 이벤트가 진실, memory는 증거로 항행 가능한 파생물.
2. **Conservative promotion** — 승격은 증거·미래 사용·안정성·확신·비휘발·무충돌을 요구.
3. **Fail-open hooks** — hook은 하네스를 절대 막지 않는다: 빠르고, 실패는 조용히 삼키되 로그.
4. **Single derivation writer** — LLM 파생 쓰기는 MCP 서버 프로세스 하나만.
5. **Local only** — 대화·이벤트를 외부 서비스로 보내지 않는다.
6. **Mirrors are derived** — Obsidian/repo/Graphify는 언제든 재생성 가능한 뷰. 미러는
   promoted-only 게이트의 예외다: recall·주입만 `promoted`로 제한되고(불변 #3), 미러는 모든 state의
   memory를 `state` frontmatter로 라벨해 전-상태 뷰로 파생한다 — 라벨이 게이트를 대신한다.

## 현재 위치

- **완료(설계 라운드 R1–R5):** R1(전면 리뷰·hook 축소), R2(checkpoint 파이프라인·상태
  레지스트리), promotion-gate 머지(candidate→validated→promoted 2단계), **R3**(신뢰 모델
  단일화·스토어 내구성), **R4**(hook 재배치·lazy drain·랭킹 재설계·후보 리뷰 루프), **R5**(구현
  리뷰 후속 수정 — cross-project fallback 차단, suffix-match 마스킹, begin_turn usefulness 배선 등).
- **완료(dogfood 라운드 R6–R13):** 실사용에서 드러난 갭을 메운 라운드들이다(설계서
  `docs/design/R6..R13-*.md`).
  - **R6** — hook usefulness echo: 주입 블록의 recall id manifest, Stop strong-echo를
    Stop-to-Stop 창에서 소비해 injected∩echoed에 usefulness 크레딧.
  - **R7** — in-band echo: recall을 `<dataDir>/context/<nonce>.md` + 포인터 한 줄로 pull, echo/
    context 2채널 크레딧·정리·TTL orphan sweep.
  - **R8** — MCP recall 관측: 검색 서빙 도구가 `McpRecall` 이벤트를 남기고 MM-내부 이벤트는
    추출 창에서 제외.
  - **R9** — 추출 컨텍스트 예산: 추출/정정 창을 고정 num_ctx 예산으로 oldest-first 트림 + 누락
    고지.
  - **R10** — 드레인 부하 제어: 호출당 LLM 추출 예산 상한, 동일 스트림 checkpoint 병합 추출,
    전용 `.drain.lock`.
  - **R11** — repo-knowledge recall: 프로젝트별 `docs/knowledge/*.md` index를 hook에서 유지하고
    recall에 promoted memory와 union으로 서빙, `kn:` hit/miss 크레딧.
  - **R12** — 추출 think-off: generateJson이 non-thinking 모델에 `think:false` 전송(+fallback·
    skip 캐시).
  - **R13** — status CLI: 읽기 전용 라이브 상태(`npm run status`).
  - **R14** — knowledge-served 신호: `## Repo Knowledge` 섹션이 실제 서빙된 호출에서만 recall
    stdout에 `mm-knowledge-served: <k>` 한 줄을 얹는다(k=0 금지, corpus-less 레포는 byte-identity
    유지). 구 relay엔 verbatim 통과로 무해, 신 relay가 strip+gate; 부재=무신호=메뉴 유지 fail-open.
  - **R15** — recall ranking replay eval(Tier 1, propose-only): R8 recall 로그 × hit/miss ×
    drain outcome을 label-export 아티팩트로 join하고(`src/label-export.ts`), 로그된 호출을
    variant config로 replay해 랭킹 품질을 채점하며(`src/replay.ts`), 그 결과를 human-gated
    제안 문서(`docs/proposals/`, status frontmatter)로 낸다(`src/propose.ts`). 서빙 경로는
    불변 — 배포는 human gate 이후 follow-up 마일스톤이다.
- **완료(전수 감사 A1–A8, `docs/plans/2026-07-04-audit-milestones.md`):** 보안·내구성·
  correctness·문서 정합을 정리했다 — hook/installer 강화(A5), 테스트 커버리지 갭(A6),
  품질·단순화 스윕과 `src/extraction.ts` 분리·tsconfig 강화(A7), 문서 정합화(A8).
- **완료(운영 라운드 R16–R17):**
  - **R16** — relay-triggered drain: sanctioned CLI 진입점(`npm run drain` = `src/drain.ts`,
    `drainAll` 공유)으로 relay가 worker 세션 뒤 backlog를 배수한다. MCP 없는 auto-relay 셋업에서도
    자동 배수 트리거가 생겼다.
  - **R17** — opencode 플러그인 vendoring + hook parity: 플러그인 템플릿이
    `integrations/opencode/plugin.ts`로 레포에 살고, codex/claude와 같은 `hook.js`·이벤트 계약을 쓴다.
- **완료(리팩터 라운드 R18, `docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md`):**
  P1–P12 문제를 T1–T11로 해소했다 — tracked 개인 backup 격리 + forbidden-path gate(T1), local-only
  Ollama fail-closed + `SELF_IMPROVE_ALLOW_REMOTE_OLLAMA` opt-in(T2), hook 전 경로 absolute deadline
  (`hookBudgetMs`, lock 대기 포함, T3), drain wall-clock deadline(`drainDeadlineMs`, `deadline` stop +
  `deferredCandidates`, T4), opencode env 단일 source(T5), memory row read-normalize/quarantine +
  sidecar 오류 lock-free 기록(T6), checkpoint-boundary fsync durability(T7, ADR
  `docs/decisions/R18-T07-ADR-raw-evidence-durability.md`), durable usage label(`usage-labels.jsonl`,
  T8), YAML-safe mirror scalar + query/session 입력 cap(T9), native `node:test` lane + offline CI
  workflow(T10), persistence/pipeline pure seam 분리와 status·`memory_stats` 공유
  `PipelineSnapshot`(T11 — `src/persistence.ts`·`src/pipeline.ts`).
- **미해결 ceiling (알고 수용 중):**
  - tracked backup을 도입한 commit은 여전히 `origin/main` history의 조상이다 — history rewrite와
    secret rotation은 **사람 승인이 필요한 별도 운영 작업**으로 남아 있다(설계서 §T1·Q1).
  - raw evidence durability는 checkpoint-boundary fsync까지다 — checkpoint 없는 마지막 turn의
    event는 power loss에서 유실될 수 있다(ADR R18-T07의 명시 ceiling).
  - remote Ollama opt-in은 전송을 허용할 뿐 TLS/네트워크 신뢰 경계는 사용자가 책임진다(§Q2).
  - CI는 offline lane만 있다(`.github/workflows/offline-gate.yml`) — integration lane(`npm run
    verify`)은 로컬 Ollama가 필요해 로컬 게이트로 남는다.
  - `scripts/verify*.mjs` 거대 스크립트는 orchestration/integration lane으로 유지되고, 새 회귀만
    `test/**/*.test.mjs`로 들어간다(T10 전략 — 일괄 이동은 비목표).
- 위 그림은 목표가 아니라 **구현된 현실**이다 — R3/R4 구현 부합성 검증:
  `docs/reviews/2026-07-02-r3-r4-implementation-review.md`.

## 명시적 비목표

- UI 리뷰 인박스 (CLI/MCP 도구로 충분해질 때까지)
- 외부 저장소/서비스 연동
- 임베딩 모델 마이그레이션 도구 (모델 교체가 실제로 일어날 때)
- sqlite 등 스토리지 엔진 교체 (JSONL 성능이 실측으로 문제 될 때)
- 시간 기반 recall decay / staleness 페널티 (랭킹은 usefulness 사용 증거만 부스트하고,
  오래됨 자체로 감점하지 않는다 — A7-T07에서 죽은 `lastUsedAt` 필드를 제거하며 확정)
