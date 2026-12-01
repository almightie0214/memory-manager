# Self Improvement Memory MCP

[![Offline gate](https://github.com/almightie0214/memory-manager/actions/workflows/offline-gate.yml/badge.svg)](https://github.com/almightie0214/memory-manager/actions/workflows/offline-gate.yml)

*Read this in [English](./README.md).*

에이전트의 장기 기억과 자기개선 루프를 위한 **로컬 우선(Local-first) MCP 서버**입니다. 작업 중 얻은 교훈·규칙·실패 기록을 명시적 승격 게이트로 관리하고, **외부 벡터 DB 없는 Hybrid RAG(BM25 + Dense Cosine RRF + MMR)**로 검색하며, CI의 결정론적 **Offline Retrieval Eval Gate**로 검색 품질 회귀를 차단합니다.

- **명시적 신뢰 생명주기** — 새 기억은 항상 `candidate`로 저장되고, 근거 확인(`validated`)을 거쳐 명시적으로 `promoted` 승격된 항목만 검색에 노출됩니다. 정정(correction)은 원본을 덮어쓰지 않으며 상태는 하향(`promoted → deprecated`)으로만 이동합니다.
- **Zero-dependency Hybrid RAG** — Dense Cosine 유사도와 코드 식별자·한/중/일 바이그램에 대응하는 BM25를 RRF(Reciprocal Rank Fusion)로 결합하고, MMR(Maximal Marginal Relevance)로 Top-K 중복을 줄입니다.
- **사용 증거 기반 랭킹 (시간 감쇠 없음)** — 실제 도움이 된 기억(`usedMemoryIds` / hook echo)만 부스트하며, 단순히 오래되었다는 이유로 감점하지 않습니다 ([ADR](docs/decisions/A7-T07-ADR-no-time-decay.md)).
- **로컬 우선 & 유연한 프로바이더** — 별도 데몬 없는 로컬 ONNX 임베딩, 로컬 Ollama(기본 loopback 제한), OpenAI 호환 엔드포인트를 모두 지원하며 Obsidian 마크다운 미러링과 Graphify 그래프 내보내기를 제공합니다.
- **책임 분리된 스토어 아키텍처** — `MemoryStore`가 락·영속화 경계를 소유하는 얇은 Facade 역할을 맡고, `retrieval`, `records`, `lifecycle`, `sessions`, `events`, `echoes`, `pipeline`, `extraction`, `attribution`, `drain` 모듈로 책임을 분리했습니다.

---

## 아키텍처

```text
  Agent / Harness Hooks (Codex · Claude · opencode · CLI)
           │
           ├── start_task / begin_turn ──► Hybrid Retrieval 파이프라인
           │                                 1. Promoted sidecar + embeddingVersion · minScore 게이트
           │                                 2. BM25 (코드 · 한/중/일 토크나이저) + Dense Cosine
           │                                 3. Reciprocal Rank Fusion (RRF) + 사용 증거 부스트
           │                                 4. 선택적 MMR 다양성 재정렬 ──► 컨텍스트 회상
           │
           └── remember / finish_task / hook 이벤트
                     │
                     ▼
             Durable JSONL 원장 & 지연 추출(Lazy Drain) 파이프라인
             candidate ──► validated ──► promoted  (명시적 승인 게이트)
                     │
                     ├──► 오프라인 평가 & 리플레이 (eval:retrieval · label-export · replay-eval)
                     └──► 미러 & 관측 도구 (로컬 대시보드 · Obsidian · Graphify JSON)
```

---

## Hybrid Retrieval & 오프라인 평가 게이트

기존 호환성을 위해 기본 검색 모드는 `dense`입니다. `SELF_IMPROVE_RETRIEVAL_MODE`를 `hybrid-rrf` 또는 `hybrid-rrf-mmr`로 설정하거나 `store.search()` 호출 옵션으로 넘기면 하이브리드 파이프라인이 활성화됩니다 ([ADR](docs/decisions/M0-ADR-hybrid-retrieval.md)).

1. **적격성 & 관련성 게이트** — `promoted` 전용 사이드카를 읽고 `embeddingVersion`, `embeddingDim`, 호출자 필터, 원시 코사인 `>= minScore` 조건을 먼저 적용합니다. 어휘 일치가 코사인 관련성 게이트를 우회할 수 없습니다.
2. **어휘 BM25 (`k1=1.2`, `b=0.75`)** — NFKC 토크나이저가 식별자·경로·에러 코드를 유지하고 `camelCase`/`snake_case`를 분해하며, OS 의존성 없이 한/중/일 바이그램을 생성합니다.
3. **동등 가중 RRF** — 부스트된 Dense 순위와 양의 BM25 결과를 `sum(1 / (rrfK + rank))`로 결합합니다.
4. **유계 MMR 재정렬** — 후보 예산(`mmrCandidates`) 안에서 `lambda * normalizedFusedScore - (1 - lambda) * maxSelectedCosine`로 유사 중복 기억이 Top-K를 독점하는 현상을 방지합니다.

`SearchResult.score`는 원시 코사인 유사도를 유지하고, 하이브리드 모드에서는 `lexicalScore`, `fusedScore`, `retrievalMode`, `mmrScore`를 함께 반환합니다.

| 환경 변수 | 기본값 | 설명 |
| :--- | :--- | :--- |
| `SELF_IMPROVE_RETRIEVAL_MODE` | `dense` | `dense` \| `hybrid-rrf` \| `hybrid-rrf-mmr` |
| `SELF_IMPROVE_RETRIEVAL_RRF_K` | `60` | RRF 스무딩 상수 |
| `SELF_IMPROVE_RETRIEVAL_MMR_LAMBDA` | `0.7` | 관련성 vs 다양성 가중치 (`[0, 1]`) |
| `SELF_IMPROVE_RETRIEVAL_MMR_CANDIDATES` | `50` | MMR 재정렬 후보 상한 |

### CI 결정론적 검색 벤치마크 (`npm run eval:retrieval`)

`npm run eval:retrieval`은 실제 `MemoryStore.search()` 경로를 통해 [고정 24문서·16쿼리 벤치마크](test/fixtures/retrieval-benchmark.json)(코드 식별자·의미 검색·한국어/CJK 단독 쿼리·중복 클러스터 포함)를 실행하고 임계치와 상대 개선 여부를 검증합니다 (`K=3`):

| Mode | Recall@3 | MRR (Top-3) | NDCG@3 | Diversity ↑ | Redundancy ↓ |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `dense` | 0.4375 | 0.4167 | 0.3836 | 0.6667 | 0.8783 |
| `hybrid-rrf` | 0.8125 | 0.9063 | 0.8853 | 0.7500 | 0.7528 |
| `hybrid-rrf-mmr` | 0.8281 | 0.8854 | 0.8320 | 1.0000 | 0.3990 |

* 통제된 합성 벡터는 CI에서 **랭킹 로직 회귀를 결정론적으로 검증**하기 위한 기준이며, 실환경 임베딩 모델 품질 측정과는 구분됩니다.
* 실제 누적된 회상 로그를 서빙 경로에 영향 없이 평가하려면 오프라인 리플레이 도구를 사용합니다:
  ```powershell
  npm run label-export   # 회상 로그·체크포인트·사용 에코 결합
  npm run replay-eval    # 후보 랭킹 설정으로 리플레이 리포트 생성
  ```

---

## 빠른 시작

### 사전 요구사항

* **Node.js 24+**
* **임베딩 프로바이더** (최초 기동 시 선택): 동의 기반 로컬 ONNX 임베딩(`nomic-embed-text-v1.5`), 로컬 Ollama, 또는 OpenAI 호환 API.

### 1. 설치 및 빌드

```powershell
npm install
npm run build
```

> 빌드 후 상주 MCP 서버가 새 `dist/`를 읽도록 MCP 클라이언트를 재시작하세요. 설정은 환경 변수 또는 `<data-dir>/settings.json`으로 관리하며 `.env` 파일은 자동 로드하지 않습니다(`.env.example`은 참고용).

### 2. stdio MCP 서버 등록

```json
{
  "mcpServers": {
    "self-improvement-memory": {
      "command": "node",
      "args": ["<repo>/dist/index.js"]
    }
  }
}
```

### 3. 로컬 임베딩 활성화 (별도 데몬 불필요)

MCP 클라이언트에서 `enable_local_embedding`으로 용량·경로를 확인한 뒤 `enable_local_embedding({ consent: true })`를 호출하거나 터미널에서 실행합니다:

```powershell
npm run setup:local-embed
```

Ollama 또는 OpenAI 호환 엔드포인트 설정은 [docs/OPERATIONS.md](docs/OPERATIONS.md#embedding--extraction-providers)를 참고하세요.

### 4. 상태 확인 및 웹 대시보드

```powershell
npm run status      # 읽기 전용 실시간 상태 및 로그 tail
npm run dashboard   # 로컬 웹 대시보드 (http://127.0.0.1:4859/)
```

---

## 주요 MCP 도구

| 분류 | 도구 | 역할 |
| :--- | :--- | :--- |
| **세션 & 회상** | `start_task`, `begin_turn`, `finish_task`, `recall`, `self_reflect` | 태스크 세션 관리, 하이브리드 컨텍스트 회상, `usedMemoryIds` 유용성 기록 |
| **신뢰 생명주기** | `remember`, `record_failure`, `validate_memory`, `promote_memory`, `deprecate_memory`, `list_candidates`, `accept_candidate` | `candidate` 저장, 근거 검증, 명시적 승격 및 폐기 |
| **파이프라인 & 점검** | `process_pending`, `memory_stats`, `list_recent_memories`, `list_recent_failures`, `search_lessons`, `enable_local_embedding` | 지연 추출 큐 처리, 스토어 통계, 로컬 임베딩 활성화 |
| **내보내기** | `export_graphify`, `sync_graphify` | Graphify JSON 그래프 및 선택적 마크다운 노트 동기화 |

---

## 검증 및 CI

[`offline-gate.yml`](.github/workflows/offline-gate.yml) 워크플로우는 `push`, `pull_request`, 수동 실행 시 **Ubuntu**와 **Windows** (Node 24) 양쪽에서 아래 게이트를 검증합니다:

```powershell
npm run igor:check                   # 벤더 매니페스트 및 SHA-256 무결성 검증
node scripts/check-igor-boundary.mjs # 타입드 RPC 경계 검증
npm run typecheck                    # TypeScript 타입 검사
npm test                             # 단위·계약 테스트 (155개)
npm run verify:offline               # 오프라인 스토어·훅·설정·평가 게이트 (120개)
npm run eval:retrieval               # 결정론적 Hybrid RAG 회귀 게이트
npm pack --dry-run                   # 배포 패키지 구성 검증
```

로컬 Ollama 데몬이 실행 중이라면 전체 통합 검증(`npm run verify`)도 실행할 수 있습니다.

---

## 세부 문서

* **[운영 · 통합 · 프로바이더 가이드 (영문)](docs/OPERATIONS.md)** — `.tgz` 오프라인 설치, Codex·opencode 플러그인, 프로바이더 경계, 훅 자동화 계약, 독립 증거 수집(`evidence-ingest`), 대시보드, 저장 구조, Obsidian·Graphify.
* **[Hybrid Retrieval ADR](docs/decisions/M0-ADR-hybrid-retrieval.md)** — BM25 + RRF + MMR 설계 결정 및 불변식.
* **[No Time Decay ADR](docs/decisions/A7-T07-ADR-no-time-decay.md)** — 시간 감쇠 대신 사용 증거 기반 랭킹을 채택한 이유.
* **[Hooks 문서](hooks/README.md)** — Fail-open 훅 러너, 회상 포인터 파일, 유용성 에코 규칙.

---

## 라이선스

[MIT](./LICENSE)
