# CURRENT_STATE

> **worker 모델:** relay가 [TASKS.md](TASKS.md) 큐의 **첫 미완료 작업 하나**를 골라 프롬프트로
> 주입하고, 세션(worker)은 그 작업만 수행한 뒤 `.relay/last_session`에 `success: <msg>` /
> `error: <사유>`만 선언한다. 검증 게이트 · `git commit` · `[x]` 전진 · 이 파일 갱신 ·
> continue/done은 **relay가 소유**한다(세션은 안 건드림). 이 파일은 relay가 기계적으로(토큰 0)
> 갱신하는 **사람용 요약**이다. (계약: [AGENTS.md](../../AGENTS.md))

## 지금까지 (Done)

<!-- relay가 세션 완료 메시지를 한 줄씩 여기에 추가한다. (예: **M1-T01 완료:** <commit msg>) -->

- **R1-T01 완료:** docs: add project-wide improvement review

- **R1-T03 완료:** chore: reduce hook autosave to lifecycle events

- **R1-T02 완료:** docs: refresh project-wide improvement review

- **R2-T01 완료:** docs: decompose memory pipeline plan into build tasks

- **R2-T02 완료:** feat: route raw hook events through store API

- **R2-T03 완료:** feat: add checkpoint detector

- **R2-T04 완료:** feat: extract pending memory candidates at checkpoints

- **R2-T05 완료:** feat: add conservative candidate promotion gate

- **R2-T06 완료:** feat: expose memory candidate states and listing

- **R2-T07 완료:** feat: apply correction hints to related memory records

- **R2-T08 완료:** feat: update memory usefulness and archive candidacy from later evidence

- **R2-T09 완료:** test start_task promoted-only injection boundary

- **R3-T01 완료:** docs: decompose R3 memory-trust-durability into ordered build tasks (T→S→V)

- **R3-T02 완료:** fix: route promotion through transitionMemory only — drop state from remember/record_failure schemas, finishTask outcome always candidate, restore critical severity

- **R3-T03 완료:** fix: make correction downward-only, non-destructive (correctionNote), top-1 blast radius, legacy-vocab safe (R3-T03 T4-T7)

- **R3-T04 완료:** feat(store): atomic tmp+rename rewrites (S1), corrupt-line quarantine reads (S2), drop appendRawEvent dedup read (S6)

- **R3-T05 완료:** feat(store): move applyCorrectionHint/transitionMemory/markSuccessfulUse/finishTask-session/remember-repoNote read-modify-write cycles inside withLock via lock-free write primitives (S3), add meta.json pid+createdAt stale-lock steal (S4)

- **R3-T06 완료:** feat(ollama/store/config): timeout Ollama calls via AbortSignal.timeout as OllamaError (S5), relax finishTask match to newest active by project+harness (S7), validate SELF_IMPROVE_HOOK_MODE off|raw|smart (S8)

- **R3-T07 완료:** feat(verify): add verify:offline gate (build + store/config/text/graph determinism, no Ollama); verify stays the integration gate (R3-T07 V3)

- **R3-T08 완료:** docs(readme): reflect removed `state` input on remember/record_failure and non-destructive downward-only correction behavior (R3-T08)

- **R4-T01 완료:** docs(handoff): decompose R4 design into ordered build tasks R4-T02..T09 (P→Q→C→V, all {solo})

- **R4-T02 완료:** feat(hook): apply size-cap sanitize + best-effort secret masking to all stored events (R4-T02 P1/P2)

- **R4-T03 완료:** feat(hook): narrow hook to fail-open recall-injection logger — smart UserPromptSubmit prints 3s-budget promoted-only recall to stdout, remove hook startTask/finishTask + looksFailed auto-record and their verify cases (R4-T03 P3-P5, V2)

- **R4-T04 완료:** feat(pipeline): move checkpoint extraction + correction scan into drainPending() with process_pending tool and atomic pipeline-state offsets (R4-T04 P6-P9)

- **R4-T05 완료:** feat(retrieval): relevance-first search (minScore + score×boost), hub-free graph expansion, embedding-similarity conflict gate (R4-T05 Q1/Q2/Q5)

- **R4-T06 완료:** feat(pipeline): surface recalled memory ids for usedMemoryIds round-trip, wire begin_turn cwd as project hint, refresh Obsidian/repo mirror notes on state/usefulness/archiveCandidate mutations (R4-T06 Q3/Q4/Q6)

- **R4-T07 완료:** feat(candidates): add memoryId to candidate records, accept_candidate rescue tool for gate-failed candidates, actionable list_candidates output (R4-T07 C1-C3)

- **R4-T08 완료:** feat(retention): rotate over-cap hook-events/checkpoints to .archive.jsonl on drain, keep candidate evidence resolvable across both files, env-overridable cap default 5000 (R4-T08 C4)

- **R4-T09 완료:** test(verify): add begin_turn drain-on-tool-call case proving an MCP tool call triggers lazy derivation drain (R4-T09 V1)

- **R5-T01 완료:** fix(extraction): skip cwd-scoped checkpoint extraction when scoping empties the window (poison advance + candidate-errors log) instead of the unconditional fallback that mis-attributed another repo's events, keep fallback for cwd-less markers, add mixed-usage verify case (R5-T01 F1)

- **R5-T02 완료:** fix(sanitize): switch SECRET_KEY from exact- to suffix-match so vendor-prefixed env names (OPENAI_API_KEY, AWS_SECRET_ACCESS_KEY) mask, add offline verify env-field masking cases (R5-T02 F2)

- **R5-T03 완료:** fix(index/store): register begin_turn recalls into the open session with the task-preferred match finishTask uses so echoed usedMemoryIds credit usefulness (F3), refresh MCP server instructions to the hook=log+inject / agent-explicit-lifecycle boundary (F6), add offline verify cases (R5-T03)

- **R5-T04 완료:** fix(hook): unwrap sanitized {truncated, preview} prompts in the recall query by extracting eventText to checkpoints.ts (reusing userAuthoredText/fieldText, F4), correct hooks/README to the argv-only harness reality (F5), add offline eventText case (R5-T04)

- **R6-T01 완료:** feat(hook): expose recalled memory id manifest in injection block and append fail-open MemoryInjection evidence event (R6-T01 H1-H2)

- **R6-T02 완료:** feat(drain): consume Stop strong-echo (usedMemoryIds+sessionOutcome:"success") at hook_stop advance, crediting injected∩echoed via markSuccessfulUse over the Stop-to-Stop window; document contract in hooks/README (R6-T02 H3-H5)

- **R7-T01 완료:** feat(hook): pull recall injection via <dataDir>/context/<nonce>.md + one-line pointer, MemoryInjection carries echoNonce/contextPath, fail-open write-first ordering (R7-T01 E1)

- **R7-T02 완료:** feat(drain): collect file echoes at hook_stop window close — credit (file∪Stop-payload)∩injected once via markSuccessfulUse, credit-then-delete echo+context, sessionOutcome:"error" veto, TTL orphan sweep of both dirs, README 2-channel contract (R7-T02 E2-E4)

- **R7-T03 완료:** feat(drain): nonce-first outcome binding ladder (recallPointer > sessionId > temporal), resolved-set credit/veto scoping, pending-echo skip for multi-Stop (R7-T03 E2-E4)

- **R7-T04 완료:** fix(installer): drop divergent MEMORY_MANAGER_DATA_DIR default so MCP server and env-less hook converge on one store (R7-T04)

- **R7-T05 완료:** fix(hook): pre-create <dataDir>/echo/ at injection so a worker's bare shell redirect to the Usage Echo path never fails; clarify design §E1 (R7-T05)

- **R7-T06 완료:** feat(installer): passthrough OLLAMA_EXTRACT_MODEL/OLLAMA_MODEL to .mcp.json and warn at install when extract model is missing from local Ollama (R7-T06)

- **R8-T01 완료:** feat(mcp): search-serving tools emit McpRecall observability events, exclude MM-internal events from extraction windows (R8-T01)

- **R9-T01 완료:** feat(extraction): trim extract/correction windows to a fixed num_ctx budget oldest-first with a loud omission note and plumb num_ctx/num_predict into generateJson (R9-T01)

- **R10-T01 완료:** feat(drain): bound drainPending() to SELF_IMPROVE_DRAIN_BUDGET LLM extractions per call with free advances exempt, process_pending loops until drained and reports throughput (R10-T01)

- **R10-T02 완료:** feat(drain): coalesce consecutive same-stream pending checkpoints into one LLM extraction over the merged span while running strong-echo credit per checkpoint, with retryable-safe run-atomic advance and a coalesced count in DrainSummary/process_pending (R10-T02)

- **R10-T03 완료:** feat(drain): guard drainPending() with a dedicated cross-process .drain.lock (mkdir+meta.json+stale-steal infra, separate path, 5-min stale threshold) acquired non-blocking so a held drain skips instantly at entry while process_pending waits ~500ms, with an ownership-checked release that avoids deleting a re-acquired holder's lock (R10-T03)

- **R11-T01 완료:** feat(knowledge): per-project repo-knowledge index on the hook path (R11-T01) — project key via .git resolution (dir=main checkout root, gitdir file worktree→main root convergence, unresolvable=fail-open skip), content-hash scan of docs/knowledge/*.md summaries (frontmatter, `# ` heading fallback), embeds under the shared hook-start deadline (min(SELF_IMPROVE_KNOWLEDGE_EMBED_MS default 2000ms, 3s recall budget − elapsed); in-flight embed abort-raced against the remainder and abandoned on overrun), and per-embed incremental persist as withLock + atomic write-rename RMW preserving use/miss counters (embed calls outside the lock); knowledge capture: Windows/Node24 process.exit libuv teardown flake (loss-free by per-embed persist; gate asserts convergence)

- **R11-T02 완료:** feat(knowledge): union-triggered repo-knowledge serving on the recall path (R11-T02)

- **R12-T01 완료:** feat(ollama): generateJson sends think:false with once-only fallback + (host,model) skip cache for non-thinking models (R12-T01)

- **R13-T01 완료:** feat(status): read-only live status CLI (npm run status) — ANSI scroll-region sticky header (GPU/Ollama-ps/pipeline backlog) + polling merged log tail with rotation reset, degrade-graceful (R13-T01)

- **R11-T03 완료:** feat(knowledge): kn: echo hit/miss classification into per-project index + Usage Echo miss-channel invite + R8 recall logging (R11-T03)

- **A1-T01 git 추적 중인 개인 memory 스토어 백업 제거 + .gitignore 패턴 보강 완료:** chore: stop tracking personal memory backup

- **A1-T02 완료:** fix(sanitize): harden secret masking and payload caps

- **A1-T03 완료:** fix hook fail-open deadline handling

- **A1-T04 완료:** fix: harden recall injection and contradiction gates

- **A1-T05 완료:** fix: sanitize finish_task checkpoints and derive echo discard paths

- **A1-T06 완료:** fix: warn when OLLAMA_HOST is not local

- **A2-T01 완료:** fix store lock stealing and accept candidate claiming

- **A2-T02 완료:** fix: harden atomic file rewrites

- **A2-T03 완료:** fix(drain): skip relay bookkeeping-only Stop extraction

- **A2-T04 완료:** fix(store): harden extraction loop — locked contradiction re-read, candidate pre-persist, mirror log-and-swallow (A2-T04)

- **A2-T05 완료:** fix(store): dedup re-derived candidates and scope conflict gate to validated/promoted memories (A2-T05)

- **A2-T06 완료:** fix(drain): clamp offsets to file length, gate corrupt-reset credit/correction side-effects, refresh drain-lock liveness, enforce never-throws (A2-T06)

- **A3-T01 완료:** fix(drain): scope extraction/echo window lower bounds and cwd-less project attribution to same (harness,cwd) stream (A3-T01)

- **A3-T02 완료:** fix(ollama): classify 404 as retryable, reject response-less envelopes, restore legacy embed fallback (A3-T02)

- **A3-T03 완료:** fix(drain): add DrainSummary failures/stop-reason channel + extractFromCheckpoint failed signal + honest process_pending reporting (A3-T03)

- **A3-T04 완료:** fix(extract): value-aware window trim (preserve user prompt) + candidate cap + reuse conflict-gate embedding + O(n) trim (A3-T04)

- **A3-T05 완료:** fix(rotation): bounded deferral lifts full rotation stall while Ollama down (rotate past 4x cap, keep pending window's events live) + extraction reads live+archive with id dedup (A3-T05)

- **A3-T06 완료:** fix(correction): O2-filter + same-stream scope scanCorrection context, narrow hasCorrectionHint (memory-referent gate, drop unreachable 아니-superstrings + 아니ㅑ typo) (A3-T06)

- **A3-T07 완료:** fix(state): normalize missing/unknown memory state to candidate + block internal promoted minting via narrowed MemoryInput/FailureInput types (A3-T07)

- **A3-T08 완료:** fix(correction): preserve review flags across usefulness echo (corrected never clears, contradicted/ambiguous clear only after N>1 uses) + render correctionNote on formatMemory/begin_turn/buildRecallInjection/mirror frontmatter + append instead of overwrite (A3-T08)

- **A3-T09 완료:** fix(graph): expandFromGraph records direct RELATED_TO neighbors as 1-hop hits + add state to graph node properties (A3-T09)

- **A3-T10 완료:** fix(session): finish_task honest already-finished/ambiguous reporting, start_task unfiltered recall, session/candidate read-normalize (A3-T10)

- **A3-T11 완료:** fix(index): sync_graphify async execFile+timeout/maxBuffer, win32 .cmd shell-spawn with backslash-safe quoting, initProject default false + install outside sync try, preserve original extract error + name ignored outDir/obsidianDir (A3-T11)

- **A4-T01 완료:** perf(store): decouple recall hot path from full-store parse via promoted-only memories.promoted.jsonl sidecar with mtime-freshness gate + full-parse fallback (A4-T01)

- **A4-T02 완료:** perf(store): creditWindowEcho live-first read with keyed-miss archive fallback (rung-1 all-nonces / rung-2 presence / rung-3 never) + bounded pruneArchives retention window (10x eventLogCap) (A4-T02)

- **A4-T03 완료:** perf(store): bound memories/candidates/candidate-errors growth in drain phase (c) via compactStore — strip embeddings from terminal deprecated/superseded rows, archive terminal candidates past cap (keep pending live, exclude accept-claims), cap candidate-errors lines, pruneArchives covers candidates.archive (A4-T03)

- **A4-T04 완료:** fix(store,index): A4-T04 search ranking/reporting coherence — tighten boost window (ratio 1.6→1.25), carry+display+log rankScore, split begin_turn graph/cosine log channels, tags OR, embedding-mismatch signal (stats+recall note), drop dead minImportance

- **A4-T05 완료:** fix(knowledge): preserve use/miss counters on transient per-doc read/stat failure (evict only readdir-absent), stat short-circuit unchanged docs via mtime+size with hash-guarded metadata writeback, BOM-strip extractSummary, win32 case-fold normalizeKnPath (A4-T05)

- **A4-T08 완료:** fix(embedding): A4-T08 strip memorySearchText scaffold + effective embeddingVersion bump (model#text-v2) keyed by search/conflict/mismatch gates + separate config.knowledgeMinScore for the knowledge corpus

- **A4-T09 완료:** fix(integrations): A4-T09 mirror sweep — temp+rename+fsync mirror/graphify writes, slugify preserves Korean via NFKC+\p{L}\p{N} (keeps _ separator), memory.id filename disambiguator, repo-note ## Lesson section, hyphenate multi-word Obsidian tags; fix verify-offline Q4 mirror filename + note Obsidian-path asymmetry in mirror-drift knowledge

- **A5-T01 완료:** fix(installer): A5-T01 staged swap — build/copy/npm ci/config into sibling temp dir then atomic rename swap with backup rollback + rm/rename retry, config paths baked to final pluginDir

- **A5-T02 완료:** fix(installer): A5-T02 check cleanup — graphify to WARNING (post-swap), embed-model presence check, corrupt marketplace.json recovery (temp+rename + .bak), drop docs/ from runtime copy

- **A5-T03 완료:** fix(installer): A5-T03 hook/server env parity — pass through tuning vars + split-risk warning

- **A5-T04 완료:** fix(config): A5-T04 unify numeric env validation (warn+range/clamp) + single-source extractModel/extractCtx defaults in loadConfig

- **A5-T05 완료:** fix(packaging): A5-T05 private:true + prestart/prestatus build guard, hooks.json/.mcp.json repo-relative templates with default env, ps1 exit-code propagation

- **A6-T01 완료:** test: cover trust-gate negative paths

- **A6-T02 완료:** test: add hook hang regression and execFileSync timeouts

- **A6-T03 완료:** test: stabilize live verify hook exits and extract model probe

- **A6-T04 완료:** chore: harden verify harness hygiene

- **A7-T01 완료:** refactor verify scripts shared helpers

- **A7-T02 완료:** refactor store append/export: one-line durable appendMemory/appendSession, precomputed repoNotePath, deduped graphify export

- **A7-T03 완료:** refactor store.ts trivial sweep: merge event+checkpoint into one lock, batch sweepEchoFiles logging, exclude receivedAt-less events from time windows, re-credit graphify export, derive candidatePrompt kinds from memoryKinds, unify error logging via logStoreError, share fieldText/userAuthoredText unwrap helper

- **A7-T05 완료:** feat(mcp): harden tool schemas — reject empty record_failure, drop finish_task 'active' status, add free-text length caps, isError on not-found, deprecate_memory tool, offset-aware occurredAt, and repoDir on record_failure; extract schemas to src/schemas.ts for offline parse tests

- **A7-T06 완료:** feat(mcp): A7-T06 response DX — finish_task credited count, list state filter, searchAndLog unify recall/search_lessons/self_reflect, candidate-id accept_candidate hint, begin_turn section dedup + preferences/facts

- **A7-T07 완료:** refactor(store): A7-T07 drop dead lastUsedAt field; declare time-based recall decay a non-goal

- **A7-T08 완료:** refactor(sweep): A7-T08 cosine dim-check, dead inspect.ts/type/key/export cleanup, anchored checkpoint nonce+decision regex

- **A7-T04 완료:** refactor(store): A7-T04 extract pure extraction/correction/ranking helpers into src/extraction.ts; store re-exports projectFromCwd, verify-offline imports from dist/extraction.js

- **A7-T09 완료:** build(tsconfig): A7-T09 enable noUncheckedIndexedAccess/noImplicitOverride/sourceMap and fix derived index-access/override errors across checkpoints,extraction,knowledge,ollama,status,store

- **A8-T01 완료:** docs(overview): A8-T01 refresh 현재 위치 to R6-R13, add R11 repo-knowledge recall corpus (## Repo Knowledge, kn: echo), fix hook budget (3s recall / 수십 ms append), document mirror exemption from promoted-only gate

- **A8-T02 완료:** docs(readme): A8-T02 replace pre-R7 push injection with R7 pull contract (+R11 union recall, hooks/README link), add list_candidates/accept_candidate/sync_graphify/deprecate_memory to Tools, placeholder machine paths + move example data dir outside repo, add verify:offline + resident-server restart guidance, specify ollama-agent stdin contract

- **A8-T03 완료:** docs(hooks): A8-T03 reflect R11 in hooks/README — Repo Knowledge section, kn: manifest/miss echo channel, kn: hit/miss classification credit rule, placeholder paths

- **A8-T04 완료:** docs(env): A8-T04 list all loadConfig vars in .env.example + note .env is never auto-loaded, fix README copy instruction to a reference pointer

- **A8-T05 완료:** docs(knowledge,design): A8-T05 correct budget-race pipe-blocking claim (POSIX-only, Windows async) and R7 §E2 orphan wording to TTL-gated-only + link ttl-gate knowledge

- **R14-T01 완료:** feat: emit knowledge-served recall marker

- **R15-T01 완료:** feat(R15-E1): offline label export joining recall logs × K3 hit/miss × drain outcomes into a machine-readable, self-documented artifact (data dir only, no repo/serving writes) — joinLabels pure core (McpRecall↔MemoryInjection nonce bind, K3 kn: path normalization, E3 error-outcome veto, personal-memory hit-only) + label-export CLI (fail-open on partial/corrupt inputs, atomic write); verify:offline case for join/hit-miss/outcome/veto/normalization/fail-open; knowledge: Stop payload session id is session_id (fallback sessionId) — read both when binding outcomes

- **R15-T02 완료:** feat(replay): R15-E2 offline recall replay eval harness — variant (boost/top-k/minScore/embedding-source) replay over the E1 label pool with drift-immune identity pin, hit-ranking-quality + displacement scoring, pre/post-M129 segmentation, sample gate, honest null miss-coverage; serving path untouched; verify + verify:offline green

- **R15-T03 완료:** feat(R15-E3): first usefulness-boost proposal round — src/propose.ts renders a human-gateable proposal doc (status:pending, M139 §Scope2 convention) or an honest insufficient-sample/identity-fail report from the E2 replay over a boostWeight sweep; propose-only (no serving/config/repo-write from the script); this round's real-data output (docs/proposals/2026-07-07-usefulness-boost.md) is the honest INSUFFICIENT-SAMPLE report (effectiveSample 0 both segments); verify-offline E3 branch test added; verify + verify:offline green

- **R15-T04 완료:** feat(R15-T04): surface McpRecall<->MemoryInjection binding coverage in label export + E3 report to distinguish no-data from stale-install starvation

- **R17-T01 완료:** feat(integrations): vendor opencode plugin as repo-tracked template (integrations/opencode/plugin.ts) with <PLUGIN_DIR> placeholder + README manual install section

- **R17-T02 완료:** feat(integrations): vendor opencode plugin as repo-tracked template (integrations/opencode/plugin.ts) with <PLUGIN_DIR> placeholder + README manual install section

- **R17-T03 완료:** fix(opencode-plugin): preserve real tool_input args under tool_response's 4000-char cap (S3)

- **R16-T01 완료:** feat(drain): R16-T01 add `npm run drain` CLI (src/drain.ts) with shared MemoryStore.drainAll() seam extracted from process_pending, env-less loadConfig model resolution, exit codes (clean/retryable/lock=0, fatal=1), formatDrainAllReport shared by MCP + CLI

- **R18-T01 완료:** chore(security): untrack personal backup with off-repo checksum-verified copy, add git ls-files forbidden-path guard to offline gate, add recovery runbook; fix real NUL bytes in replay.ts join separators (R18-T01)

- **R18-T02 완료:** R18-T02 local-only Ollama boundary — block non-loopback/malformed OLLAMA_HOST before any fetch (SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true opt-in); MCP/drain abort actionably, hook logs bounded + exits 0, status shows BLOCKED/[remote opt-in]; also lands R18-T01's missed data-backup untrack (guard was red, out-of-repo backup checksums verified)

- **R18-T03 완료:** R18-T03

- **R18-T04 완료:** R18-T04 drain wall-clock deadline: bound MCP-entry drains (deadlineAt to generate/candidate embeds, pending-vs-advance split on durability, deferredCandidates + "deadline" stop reason; CLI drainAll stays full); also untrack data.pre-dogfood-backup-20260702 (R18-T01 documented intent — forbidden-path gate was red)

- **R18-T05 완료:** R18-T05 opencode config single source (Q4): plugin spawns hook children with explicit ambient env, README/.env.example replace MCP-block env with persistent-env guidance + migration, fix sessionId shadow and fail-open tool serialization, add template transpile/parity gate; redo pre-dogfood untrack (staged deletion lost twice — knowledge addendum)

- **R18-T06 완료:** fix: read-normalize memory rows with reasoned quarantine and lock-free promoted-sidecar error logging (R18-T06)

- **R18-T07 완료:** feat: adopt checkpoint-boundary fsync for raw evidence (R18-T07 Q5 measured +10ms p95 vs 3000ms hook budget; event-before-marker contract in ADR + verify-offline; re-untrack data.pre-dogfood-backup)

- **R18-T08 완료:** feat(labels): durable usage-labels.jsonl before echo consumption; exporter durable-first with id/nonce dedup + legacy echo fallback; knowledge-echo excluded from spine; eventLogCap compaction (R18-T08)

- **R18-T09 완료:** fix: serialize mirror frontmatter via one YAML-safe quoting helper and apply shared MCP query/task/tags caps (R18-T09, P10/P12)

- **R18-T10 완료:** test: R18 회귀를 native node:test lane(test/*.test.mjs)으로 분리하고 offline 게이트가 이를 orchestrate하며 windows+linux offline CI workflow 추가 (R18-T10)

- **R18-T11 완료:** refactor(store): move T3/T4/T6-locked pure seams to persistence.ts/pipeline.ts, share PipelineSnapshot between status and memory_stats, update Overview to R18 reality (R18-T11)

- **R19-T01 완료:** docs(R19-T01): 파이프라인 건강 진단 리포트 — backlog 7,212=eventOffset 동결(phase b 예산 기아)+drain 트리거 희소 분해, echo 소비 멱등성 코드 핀, GC 표(knowledge 인덱스는 GC 대상 아님 명시)

- **R19-T02 완료:** feat(drain): unstarve phase (b) event scan (free advances need no budget) + size drain budget to the T4 deadline window (3→8) + launch live event-backlog catch-up via drain CLI (R19-T02)

- **R19-T03 완료:** test(R19-T03): pin GC-consumed echo re-resolution as no-double-credit; ADR R19-T03 — retention for consumed echo/context is the existing label-then-delete lifecycle; redo backup untrack (git rm --cached)

- **R19-T04 완료:** feat(status): R19-T04 surface pipeline BACKLOG warning when pending events exceed threshold (SELF_IMPROVE_EVENT_BACKLOG_WARN, default 2000, min 1); redo staged untrack of data.pre-dogfood-backup-20260702 (checksums verified) + knowledge: expectedChecks counts steps not asserts

- **R19-T05 완료:** feat(config): switch extraction-model default llama3.2 -> ornith:9b across loadConfig/installer/.mcp.json/.env.example (R19-T05)

- **R20-T01 완료:** R20-T01: feat: split candidate-errors by severity kind (skip|info|failure); status err counts failures only

- **R21-T01 완료:** R21-T01: fix: enforce one deadline across local embedding stages

- **R21-T02 완료:** R21-T02: fix: harden local embedding setup runtime safety

- **R21-T03 완료:** R21-T03: fix: preserve status helper argument order

- **R21-T04 완료:** R21-T04: docs: document zero-config local embedding setup

- **R22-T01 완료:** R22-T01: feat: package installable tgz with verified pack whitelist

- **R22-T02 완료:** R22-T02: fix(config): align integration verification with qwen3:8b fallback

- **R22-T03 완료:** R22-T03: docs: document tgz installation and MCP registration flow

- **MMACP1-T01 완료:** fix(learning): fail closed on duplicate durable bundle IDs

- **MMACP1-T02 완료:** MMACP1-T02: fix(learning): validate legacy lifecycle collection invariants

- **MMACP1-T03 완료:** feat(learning): add frozen recall attribution lineage

## Task 규칙 (지금)

- 1 Task = 1 Session. **worker 모델:** relay가 큐 첫 `- [ ]`를 골라 프롬프트로 주입 → 세션은 작업
  후 `success: <msg>` / `error: <사유>`만 선언(push 금지, commit·`[x]`·이 파일 갱신은 relay).
- continue/done은 **relay가 판단**: 큐에 `- [ ]`가 남으면 다음 세션, 전부 `- [x]`면 정지.
- 코드 건드린 Task만 검증 게이트 + 자가리뷰. 문서만 바꾼 Task는 생략(학습 회수 주입은 받음).

## 다음 작업 (next)

큐 비었음 → done

> 이 섹션은 relay가 큐의 첫 `- [ ]`에서 derive해 갱신하는 **사람용 포인터**다.

## backlog (사람이 우선순위 지정)

<!-- 아직 큐에 넣지 않은, 사람이 우선순위를 매길 후보를 한 줄씩 둔다. -->
