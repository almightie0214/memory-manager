# Memory Manager Design Review — 2026-07-02

> Scope: full `src/`, `hooks/`, `scripts/verify.mjs`, `AGENTS.md`, `docs/agent-policy.md`, `README.md`,
> reviewed against `docs/plans/2026-06-30-001-feat-memory-pipeline-plan.md` after merging
> `codex/memory-lifecycle-cleanup` (efbda19) into main.
> This review is the rationale anchor for `docs/design/R3-memory-trust-durability.md` and
> `docs/design/R4-memory-pipeline-retrieval.md`.

## System map (current)

Three execution surfaces share one file store:

- **MCP server** (`src/index.ts`): 15 tools — lifecycle (`start_task`/`finish_task`), storage
  (`remember`/`record_failure`), retrieval (`recall`/`begin_turn`/`self_reflect`/`search_lessons`),
  gating (`validate_memory`/`promote_memory`), inspection (`list_candidates`, `memory_stats`, ...).
- **Hook runner** (`src/hook.ts`): a fresh Node process per harness event. Logs raw events; in
  smart mode maps `UserPromptSubmit`→startTask, `Stop`→finishTask, failed `PostToolUse`→record.
- **File store** (`src/store.ts`): six JSONL files + directory lock, Ollama embeddings (recall),
  local LLM (candidate extraction and correction classification), state machine
  `candidate → validated → promoted → deprecated/superseded`, Obsidian/repo/Graphify mirrors.

Pipeline: raw event append → checkpoint detection (Stop / PreCompact / finish_task / "Decision"
regex) → LLM candidate extraction over last-20 events → conservative gate → `validated` memory →
explicit `promote_memory` → recall eligibility. In parallel: correction hints ("아니", "수정", ...) →
LLM intent classification → state changes on related memories.

## D. Structural design flaws (severity order)

### D1. The promotion gate is decorative — four creation paths, four trust levels ★top priority

`allowedTransitions` is enforced only in `transitionMemory`; creation accepts any state:

| Path | Created state | Pointer |
|---|---|---|
| explicit `remember` | `candidate` default, but `state:"promoted"` accepted | `src/index.ts` recordStates enum |
| `record_failure` | `promoted` accepted directly | `src/index.ts` failureInputSchema |
| `finish_task` + learned | unconditionally `promoted` (only failed → candidate) | `src/store.ts` finishTask |
| auto extraction | `validated` | `src/store.ts` extractCandidates |
| correction | any state the LLM picks — can promote a candidate, bypassing transitions | `src/store.ts` applyCorrectionHint |

Trust inversion: a deliberate `remember`ed preference is locked at `candidate` (never recalled
without a two-step promotion nobody performs), while a casual `finish_task` learned line goes
straight to `promoted` injection context.

### D2. The automation loop is half-wired — hooks recall but cannot inject

`UserPromptSubmit` hook runs `startTask` (embedding search, limit 7) per prompt and **discards the
result** — nothing is printed to stdout, which is the standard injection channel. Cost without
benefit; injection depends entirely on the agent voluntarily calling `start_task`/`begin_turn`;
hook-created sessions duplicate agent-created ones.

### D3. Multi-process concurrency — the lock does not protect read-modify-write

Hook = process per event, MCP server = resident: concurrency is the default state.
`applyCorrectionHint`, `transitionMemory`, `markSuccessfulUse`, `finishTask`, and `remember`'s
repoNote update all do `list()` **outside** the lock → mutate → full rewrite inside the lock.
A concurrent append in the window is silently erased by the rewrite. Only `appendMemory` holds the
lock across read+write.

### D4. Durability — one crash can kill the whole store

- Non-atomic rewrites: `rewriteMemories` overwrites the full file with `writeFile` (no temp+rename).
  Crash mid-rewrite (including hook timeout kill) = whole `memories.jsonl` lost/truncated.
- One corrupt line = total read failure: per-line `JSON.parse` throws abort every read.
- Lock leak bricks the store: a process dying while holding `.write.lock` leaves it forever;
  no stale detection (pid/age). All writes then fail after the 1s retry cap.
- Ollama `fetch` has no timeout (`src/ollama.ts`) — the head of the failure chain above.

### D5. Global single store mixes projects + extraction loses metadata

- Default dataDir is global (home dir): events from all projects/harnesses share one
  `hook-events.jsonl`; the last-20 extraction window interleaves concurrent sessions of
  different repos.
- Auto extraction calls `remember()` without project/harness → everything lands as
  `unknown-project` and is **permanently filtered out** of project-scoped recall even after
  promotion. The pipeline's output is structurally invisible at its consumption point.

### D6. Candidate review loop is a dead end

- Gate-failed candidates persist in `candidates.jsonl` as `state:"candidate"` with **no memory
  record** — `validate_memory`/`promote_memory` need a memory id, so failed candidates can never
  be rescued. No `accept_candidate` path exists.
- Gate-passed candidates have **no link to the created memory id**, so
  `list_candidates` → `promote_memory` has no navigable path.
- `candidates.jsonl` records are frozen snapshots; nothing ever updates them.

Plan R9/R15 ("pending candidates stay reviewable") is unimplemented in practice.

### D7. Heavy LLM pipeline inside synchronous hooks

One `appendRawEvent` can serially run: full event-file read (dedup) → correction LLM
classification → checkpoint detection → extraction LLM call — all blocking the harness.
Triggers are hair-trigger:

- `"수정"` hint: everyday Korean editing requests ("이 함수 수정해줘") fire the correction
  classifier on nearly every prompt.
- `design_decision_evidence` regex runs over the whole payload JSON: merely Reading a file that
  contains the word "Decision" triggers a checkpoint + LLM extraction from PostToolUse.

### D8. Retrieval ranking — "selective injection" isn't

- Sort order is `importance → usefulness → similarity`: relevance is the last tiebreaker; an
  irrelevant critical memory always beats an exactly-matching medium one.
- No similarity threshold: with ≤ limit promoted memories, everything is injected regardless of
  relevance. Violates the plan's "Injection stays selective".
- Graph expansion 2-hop passes through `kind:`/`harness:` hub nodes, connecting essentially all
  memories — expansion output is low-signal noise dominated by tag-overlap counts.

### D9. Decay (plan R12–R13) is half-implemented

- `markContradictedMemories` sets `archiveCandidate=true` but leaves `state: promoted` — a
  contradicted memory keeps being injected. `search` never consults `archiveCandidate`.
- The usefulness path (`finish_task(usedMemoryIds)` ∩ session recalls) is dead in practice: session
  matching requires exact task-string equality, which hook-driven Stop text never satisfies →
  sessions leak as `active` forever, usefulness never increments.
- No time-based unused decay at all.

### D10. Correction is destructive and unconfirmed

- A single small-LLM decision silently mass-updates all tied best-score matches — no confirmation
  step (plan F2 says "present or apply"; no present path exists).
- `newSummary` overwrites original summary/content (evidence destruction) and the embedding is
  **not recomputed** → vector/content mismatch.
- State assignment ignores `allowedTransitions` (see D1).

## B. Implementation defects

| # | Pointer | Issue |
|---|---|---|
| B1 | `src/store.ts` appendRawEvent | Reads the whole events file per append for id dedup; hook ids are always fresh so dedup never fires — pure O(n) cost growing with file size |
| B2 | `src/hook.ts` looksFailed | Scans only top-level keys; Claude Code/Codex nest failure signals under `tool_response` — tool-failure capture is de facto dead |
| B3 | `src/hook.ts` | Only PostToolUse is sanitized; PreCompact can store transcript-sized payloads verbatim, which later flow into local-LLM prompts |
| B4 | `src/store.ts` remember | One remember = full list read + full graph rebuild + full graph write; ~15KB embedding inlined per JSONL line, parsed on every operation |
| B5 | `src/store.ts` normalizeCorrectionDecision | Old-vocabulary LLM outputs fall through to `deprecated` without `normalizeState` mapping (prompt now fixed; parser defense missing) |
| B6 | `src/index.ts` begin_turn | `cwd` parameter accepted but unused |
| B7 | `src/store.ts` transitionMemory | Obsidian/repo mirrors are not rewritten on state transitions → permanent state drift in mirrors |
| B8 | `src/store.ts` extractCandidates | Extracted memory kind is always `insight`; candidate classification lost |
| B9 | `scripts/verify.mjs` | The only gate requires live Ollama; no offline gate (carried from 2026-06-30 review, unresolved) |
| B10 | `src/config.ts` | `SELF_IMPROVE_HOOK_MODE` typos silently behave like raw (carried, unresolved) |
| B11 | data dir | No rotation/retention for hook-events/checkpoints/candidates; checkpoints.jsonl is write-only |
| B12 | `src/store.ts` conflictingMemories | Conflict = exact lowercase title match — near-zero hit rate for LLM titles; plan R8 "no conflict" gate is a no-op; embeddings exist but unused for similarity |
| B13 | storage-wide | No secret masking — tokens in prompts/tool output flow into the event log → LLM evidence → Obsidian/repo notes (git-committable) |
| B14 | `src/types.ts` | `FailureSeverity` dropped `critical` — old callers get zod-rejected (silent breaking change) |

## F. AGENTS.md / agent-policy.md findings

Timeline: AGENTS.md landed in the init commit (2026-06-30) with the MCP section already prepended
and has never been edited, while the MCP redesigned three times since (R1-T03 hook reduction, R2
candidate pipeline, promotion-gate merge). The contract froze in the eager-capture era.

- **F1. Structural scar** — the MCP section (lines 3–14) sits *above* the preamble that defines
  what the file is (lines 16–19).
- **F2. Contract vs. state model** — the contract says "저장하면 된다" (`remember`, `finish_task`
  learned) but never mentions `validate_memory`/`promote_memory`: following it verbatim makes
  deliberate memories vanish (candidate, never recalled) while casual learned lines inject
  unvetted (promoted). `docs/agent-policy.md` is one generation older still.
- **F3. Philosophy conflict** — "레포지토리가 source of truth, 대화 기록은 임시" vs.
  "start_task가 반환한 (대화-파생, 레포 밖) memory를 먼저 확인한다", with no reconciliation
  clause (memory-as-advisory-hint).
- **F4. Dual learning channels, no boundary rule** — the same trigger (교훈/결정) has two sinks:
  repo (`docs/knowledge`, `docs/decisions`; the only channel relay's learning menu reads) and the
  global MCP store. No rule says which is canonical.
- **F5. Responsibility table** omits memory lifecycle; "세션" means both relay worker session and
  MCP TaskSession in one document.
- **F6. Template residue** — verification gate and self-review trigger examples are Rust
  (`cargo`, `.rs`/`Cargo*`) in a TypeScript repo; the actual gate (`npm run verify`/`typecheck`)
  appears nowhere.
- **F7. Dead reference** — `Overview.md` did not exist (fixed alongside this review).
- **F8. Data boundary silence** — the safety section gates secret handling on human approval while
  the contract-mandated hooks auto-store prompts/tool output globally with no masking (B13);
  bundled `hooks/hooks.json` points at the dev tree's `dist/`, so rebuilding mid-task mutates live
  hook behavior for concurrent sessions.

## Resolution mapping

- D1, D3, D4, D10, B1, B5, B11(partial), B14 → `docs/design/R3-memory-trust-durability.md`
- D2, D5, D6, D7, D8, D9, B2, B3, B4(partial), B6, B7, B8, B12, B13 →
  `docs/design/R4-memory-pipeline-retrieval.md`
- F1–F8 → AGENTS.md rewrite + `docs/agent-policy.md` absorption + `Overview.md` (done alongside
  this review, outside the milestone queue)
- B9, B10 remain from the 2026-06-30 review; fold into R3 decompose where cheap.
