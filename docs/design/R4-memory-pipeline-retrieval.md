# R4 — Memory Pipeline Rearchitecture & Retrieval Quality

> Rationale: `docs/reviews/2026-07-02-memory-manager-design-review.md` (D2, D5, D6, D7, D8, D9,
> B2, B3, B6, B7, B8, B12, B13). Depends on R3 (atomic writes, locked RMW, trust model) being
> complete. Build tasks point at §-numbered requirements below.

## Goal

After R4:

1. Hooks are fast, fail-open loggers that **inject** recalled context instead of discarding it;
   all LLM derivation (extraction, correction) runs lazily in the MCP server process.
2. Retrieval is relevance-first with a similarity threshold; graph expansion stops routing through
   hub nodes; decay signals actually affect what gets injected.
3. The candidate review loop is closed: every candidate is navigable to a memory id, and
   gate-failed candidates can be rescued.

## Design decisions

- **Lazy drain over background daemons.** Derivation work (candidate extraction, correction
  classification) is queued by markers and drained by the MCP server on its next tool call
  (`start_task`, `begin_turn`, `finish_task`) or via an explicit `process_pending` tool. Rationale:
  keeps a single derivation writer (with R3's locking this removes the practical race surface), no
  orphan background processes on Windows, and hook latency stays flat. Trade-off: extraction lags
  until the next MCP interaction — acceptable for a memory system.
- **Hooks inject, sessions are agent-explicit.** The value of the hook is context injection via
  stdout; session bookkeeping via hooks produced duplicate, never-closed sessions (review D2, D9).
  `start_task` remains the only session creator.
- **Delete dead capture instead of keeping it decorative.** `looksFailed` auto-recording cannot
  fire on real nested harness payloads (B2); explicit `record_failure` and the extraction pipeline
  cover failures.

## Requirements

### Pipeline & hooks (P)

- **P1.** Sanitization applies to **all** stored events, not just PostToolUse: same size caps
  (strings > 4000 chars truncated with `{truncated, bytes, preview}`, `tool_response` summarized,
  commands capped at 1000) for `UserPromptSubmit`, `Stop`, `PreCompact`, `SessionStart` payloads.
- **P2.** Secret masking pass before persisting any event payload: mask values matching common
  credential shapes (key/token/secret/password/bearer assignments, `AKIA[0-9A-Z]{16}`,
  `gh[pousr]_[A-Za-z0-9]{36,}`, long hex/base64 after key-ish names) with `***`. Masking is
  best-effort defense in depth, not a guarantee — document that in README.
- **P3.** Hook `UserPromptSubmit` (smart mode): after logging, run threshold-gated promoted-only
  recall and **print a compact context block to stdout** for harness injection. Hard budget: if
  recall (embed call) does not complete within 3s or errors, print nothing and exit 0 (fail-open).
  No session creation in hooks (remove the `startTask` call).
- **P4.** Hook `Stop`/`PreCompact`: append the raw event + checkpoint marker only. Remove the
  hook-side `finishTask` call (its session matching never fired; sessions are agent-owned per
  design decision).
- **P5.** Remove `looksFailed` PostToolUse auto-recording and its helpers; update hooks/README and
  verify cases accordingly.
- **P6.** Derivation drain: checkpoint extraction and correction scanning move out of
  `appendRawEvent` into a `drainPending()` store method that (a) processes unextracted checkpoint
  markers, (b) scans unscanned `UserPromptSubmit` events for correction hints. Progress (last
  processed offsets/ids) persists atomically in `<dataDir>/pipeline-state.json`. `drainPending()`
  is invoked at the start of `start_task`, `begin_turn`, and `finish_task` tool calls, and by a new
  `process_pending` MCP tool. Drain failures log to `candidate-errors.jsonl` and never fail the
  invoking tool.
- **P7.** Checkpoint detector scope: `design_decision_evidence` inspects only user-authored text
  (`prompt`/`message` fields of `UserPromptSubmit` events), never whole payload JSON of tool
  events.
- **P8.** Extraction window: events since the previous checkpoint (cap 50), filtered to the same
  `harness` and `cwd` as the checkpoint's originating event. The hook records `harness` (argv) on
  every raw event to make this filter possible.
- **P9.** Extraction passes `project` (derived from the window's `cwd`) and `harness` into
  created candidates and memories, and carries the candidate's classified kind when the extractor
  provides one (default `insight`).

### Retrieval & decay (Q)

- **Q1.** `search()` ranks relevance-first: filter `score >= minScore` (default 0.25, env
  `SELF_IMPROVE_MIN_SCORE`), then sort by `score × boost` where boost =
  importance factor (low 0.9 / medium 1.0 / high 1.1 / critical 1.2)
  × usefulness factor (`min(1 + usefulness × 0.02, 1.2)`)
  × archive penalty (`0.5` when `archiveCandidate`).
- **Q2.** Graph expansion excludes `kind:` and `harness:` hub nodes from traversal; `tag:`,
  `project:` and `RELATED_TO` edges remain. Nodes with degree > 20 are skipped as hubs.
- **Q3.** `begin_turn`/`start_task` responses include memory ids so agents can echo
  `usedMemoryIds` back to `finish_task` (usefulness credit path; session matching fixed in R3-S7).
- **Q4.** State transitions rewrite the Obsidian and repo mirror notes when they exist, so mirror
  frontmatter (`state`, `usefulness`, `archiveCandidate`) stops drifting (B7).
- **Q5.** Conflict detection for the extraction gate upgrades from exact-title match to embedding
  similarity: a candidate conflicts when an existing non-deprecated memory has cosine ≥ 0.85 and a
  different summary. Contradicted memories keep `archiveCandidate` marking (consequence now real
  via Q1's penalty). Auto-deprecation after repeated contradictions is deferred
  (future trigger comment at the marking site).
- **Q6.** Remove the dead `cwd` parameter from `begin_turn` (B6) or wire it as the project hint —
  pick one, do not keep an accepted-but-ignored parameter.

### Candidate review loop (C)

- **C1.** Candidate records gain `memoryId`, set when a memory is created from the candidate
  (extraction or acceptance).
- **C2.** New MCP tool `accept_candidate(candidateId, reason)`: creates a `validated` memory from
  a stored candidate that has no `memoryId` (i.e. gate-failed), then updates the candidate record
  (`state: "validated"`, `memoryId`) via locked atomic rewrite.
- **C3.** `list_candidates` output includes `memoryId` and, for `validated` entries, the exact
  `promote_memory` call needed — the list must be actionable, not a snapshot.
- **C4.** Event-log retention: on drain, when `hook-events.jsonl` exceeds a cap (default 5000
  events, env-overridable), rotate the oldest events into `hook-events.archive.jsonl` (same for
  size-capped `checkpoints.jsonl`). Evidence ids referenced by candidates stay resolvable across
  rotation (search both files).

### Verification (V)

- **V1.** Extend verify: hook stdout injection (prompt event → context block on stdout within
  budget; Ollama-down → empty stdout, exit 0), no hook session creation, drain-on-tool-call
  (checkpoint marker → candidates appear after `begin_turn`), sanitize-all-events, secret masking,
  threshold + boost ranking order, hub-free graph expansion, `accept_candidate` rescue path,
  extraction project/harness tagging, rotation.
- **V2.** Update/remove verify cases tied to deleted behavior (hook startTask/finishTask,
  looksFailed) in the same tasks that delete it.

## Scope boundaries

- No UI inbox; review stays CLI/MCP (`list_candidates`, `accept_candidate`).
- No re-embedding/migration tool for embedding model changes (future trigger: model swap).
- No storage engine change (JSONL + R3 atomicity stays).
- No external network targets; everything remains local (plan Scope Boundaries).

## Acceptance

- `npm run verify` and `verify:offline` green with the new cases.
- A prompt in a hooked harness receives injected promoted-memory context (observable stdout) with
  zero LLM/generate calls on the hook path.
- A gate-failed candidate can be rescued to `validated` and then promoted, entirely through MCP
  tools, and appears in subsequent recall.
- With two repos sharing one dataDir, extraction never attributes a memory to the wrong project.
