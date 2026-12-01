# R3 — Memory Trust Model & Store Durability

> Rationale: `docs/reviews/2026-07-02-memory-manager-design-review.md` (D1, D3, D4, D10, B1, B5,
> B9, B10, B14). This document defines the target state; build tasks point at §-numbered
> requirements below.

## Goal

One promotion authority, one durable store. After R3:

1. Every externally-created memory starts at `candidate`; `promoted` is reachable **only** through
   `transitionMemory` (validated → promoted). No creation path or correction path can bypass it.
2. The store survives crashes, concurrent processes, and corrupt lines without data loss.

## Why now

The candidate/validated/promoted state machine exists but is enforced only in `transitionMemory`;
four creation/correction paths bypass it (review D1), inverting the trust model. Meanwhile the
store's rewrite paths are non-atomic and read-modify-write cycles run outside the lock (D3, D4) —
both violate the AGENTS.md "절대 줄이지 말 것" list (crash-safety, data-loss prevention).

## Design decisions

- **Boundary enforcement lives at the tool layer.** `MemoryStore` keeps an internal, permissive
  API (`MemoryInput.state` stays, needed for extraction's `validated`); the MCP tool schemas and
  internal call sites enforce the trust rules. External callers cannot name a state.
- **Corrections demote, never promote.** Correction is evidence *against* a memory; upward moves
  require the explicit validate/promote tools.
- **Corrections annotate, never overwrite.** Original content is evidence; correction output is
  an annotation. This also keeps stored embeddings truthful without re-embedding.
- **Stay on JSONL this round.** Atomic writes + line tolerance fix the durability class of bugs.
  Splitting embeddings out of `memories.jsonl` or moving to sqlite is deferred until measured
  (future trigger: `list()` latency noticeable at ~1000+ memories).

## Requirements

### Trust model (T)

- **T1.** Remove `state` from the `remember` and `record_failure` MCP input schemas. Both tools
  always create `state: "candidate"`. `MemoryInput.state`/`FailureInput.state` remain as internal
  fields used only by in-process callers (extraction).
- **T2.** `finishTask` outcome memories are always created as `candidate` (both completed-with-
  learned and failed). Delete the `promoted` branch.
- **T3.** `promoted` is only ever assigned by `transitionMemory` (from `validated`, per
  `allowedTransitions`). Auto extraction may create at most `validated` (unchanged).
- **T4.** `applyCorrectionHint` state changes go through the transition rules and may only move
  **downward**: `promoted → deprecated|superseded`, `validated → deprecated`,
  `candidate → deprecated`. An LLM decision naming an upward/invalid target applies no state
  change (the correction note in T5 is still recorded).
- **T5.** Corrections are non-destructive: `summary`/`content` are never overwritten. The LLM's
  `newSummary` is stored in a new optional `correctionNote` field, and the correction utterance is
  appended to `evidence` (existing behavior). Embeddings are therefore never stale.
- **T6.** Correction blast radius: the state change applies to the **top-1** scored related memory
  only. If several memories tie at best score, none changes state; the tied set gets
  `archiveCandidate=true, archiveReason="correction-ambiguous"` for later review.
- **T7.** Parser defense: correction/extraction LLM outputs run through `normalizeState` before
  the allowed-values check, so legacy vocabulary (`pending`/`archived`/`rejected`) maps instead of
  falling through to a destructive default.
- **T8.** Restore `critical` to `FailureSeverity` (accept it, map to importance `critical`) so old
  callers are not zod-rejected (review B14).

### Store durability & concurrency (S)

- **S1.** All full-file rewrites (`memories.jsonl`, `sessions.jsonl`, `candidates.jsonl`) are
  atomic: write `<file>.tmp` in the same directory, then `rename` over the target.
- **S2.** Line-tolerant reads: a `JSON.parse` failure on one line skips that line and appends it
  (with source file + timestamp) to `<dataDir>/corrupt-lines.jsonl` instead of aborting the read.
  A skipped line must not be silently re-serialized away on the next rewrite of the same file
  unless it was already quarantined.
- **S3.** Every read-modify-write cycle runs entirely inside `withLock`: `applyCorrectionHint`,
  `transitionMemory`, `markSuccessfulUse`, `finishTask`'s session update, and `remember`'s
  repoNotePath update. Plain reads stay lock-free.
- **S4.** Stale-lock recovery: the lock directory contains `meta.json` (`pid`, `createdAt`).
  Acquisition steals the lock when the holder pid is dead or `createdAt` is older than 30s.
- **S5.** All Ollama calls take an `AbortSignal.timeout`: embed 15s, generate 60s, both
  overridable via env (`OLLAMA_EMBED_TIMEOUT_MS`, `OLLAMA_GENERATE_TIMEOUT_MS`). Timeouts surface
  as `OllamaError`; existing per-caller error handling applies.
- **S6.** Delete the whole-file dedup read in `appendRawEvent` (ids are always freshly generated;
  the check can never fire). `appendRawEvent` becomes mkdir + locked single `appendFile`.
- **S7.** `finishTask` session matching: when `sessionId` is absent, match the newest `active`
  session with the same `project` + `harness`; exact task-text match is the tiebreaker, not the
  requirement (carried from the 2026-06-30 review, P1).
- **S8.** Validate `SELF_IMPROVE_HOOK_MODE` against `off|raw|smart`; unknown values fall back to
  `smart` with a warning line on stderr (carried, B10).

### Verification (V)

- **V1.** Extend `scripts/verify.mjs`: creation-state clamp (tool-layer `remember` without state →
  `candidate`; extraction → `validated`; `finish_task` learned → `candidate`), correction
  downward-only + top-1 + non-destructive (summary preserved, `correctionNote` set), corrupt-line
  tolerance, stale-lock steal, session matching by project+harness.
- **V2.** Existing verify cases asserting the old behavior (e.g. correction deprecating *all*
  related records) are updated to the new contract in the same task that changes the behavior
  (TDD: red first).
- **V3.** Add `verify:offline` script: build + deterministic store/config/text/graph checks with
  no Ollama dependency (carried, B9). `verify` remains the integration gate.

## Scope boundaries

- No hook.ts behavior changes (R4).
- No ranking/decay/candidate-loop changes (R4).
- No storage engine change, no embedding file split (future trigger, see Design decisions).
- README sync for removed `state` inputs and new behavior is in scope (small docs task at the end).

## Acceptance

- `npm run verify` (updated) and `npm run verify:offline` green.
- Grep-level invariant: no call site outside `transitionMemory` assigns `state: "promoted"` to a
  stored record (except the legacy-read back-compat mapping in `normalizeStoredMemory`).
- Kill -9 during a rewrite leaves either the old or the new file intact (manual reasoning +
  tmp+rename code path; no partial-file state).
