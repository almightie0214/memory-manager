# R3·R4 Implementation Review — 2026-07-02

> Scope: the 17 commits ff1046e..6a7bcb6 implementing `docs/design/R3-memory-trust-durability.md`
> and `docs/design/R4-memory-pipeline-retrieval.md`, reviewed against each design's §Requirements
> and §Acceptance. Full read of `src/store.ts`, `src/hook.ts`, `src/index.ts`, `src/sanitize.ts`,
> `src/ollama.ts`, `src/config.ts`, `src/checkpoints.ts`, `src/graph.ts`, `src/types.ts`,
> `src/integrations.ts`, plus README/hooks-README spot checks.
> Gates at review time: `typecheck` clean, `verify` 37 PASS, `verify:offline` 17 PASS.

## Conformance summary

All core invariants hold:

- **T3 single promotion gate** — the only `state: "promoted"` assignment in `src/` is the
  legacy-read mapping in `normalizeStoredMemory` (`src/store.ts:1052`), the acceptance-allowed
  exception. Creation paths clamp to `candidate`; extraction/acceptance stop at `validated`.
- **T4–T7 correction** — downward-only via `downwardStates` + `allowedTransitions`, top-1 blast
  radius with tie→`correction-ambiguous` marking, non-destructive `correctionNote`, legacy
  vocabulary normalized before the allowed-values check with a non-destructive `candidate`
  fallback.
- **S1–S8 durability** — tmp+rename atomic rewrites, corrupt-line quarantine with re-quarantine
  dedup, every read-modify-write inside `withLock`, stale-lock steal (pid>0 guard, 30s age),
  Ollama timeouts wrapping both fetch and body read, dedup read removed, session matching by
  project+harness, hook-mode validation.
- **P1–P9 pipeline** — sanitize+mask on all events, hook narrowed to a fail-open logger+injector
  (3s race, explicit `process.exit(0)` for in-flight fetches), `looksFailed` removed, lazy
  `drainPending()` with retryable/poison distinction and per-phase durable offsets, user-text-only
  design-decision detector, window scoping by harness+cwd, project/harness/kind tagging.
- **Q1/Q2/Q4/Q5/Q6 retrieval** — minScore + score×boost exactly per design, hub-free expansion
  (kind:/harness:/degree>20), mirror refresh at every mutation site, embedding-based conflict gate
  with matched builder text, `begin_turn` cwd wired as project hint.
- **C1–C4 review loop** — candidate `memoryId`, `accept_candidate` (refuses already-backed),
  actionable `list_candidates`, rotation that respects consumer offsets, defers while a checkpoint
  is pending, and orders archive→offsets→shrink for crash safety.

Nine new `docs/knowledge/` entries were captured during the build.

## Findings

### F1. Extraction fallback can attribute candidates to the wrong project (medium)

`src/store.ts` `extractFromCheckpoint`: when harness+cwd scoping empties the window, it falls back
to the unscoped time window **unconditionally**. Scenario: repo A has hooks; a hook-less harness in
repo B calls `finish_task(repoDir=B)` → zero events match cwd B → fallback window = repo A's
events → candidates extracted from A's conversation are tagged `project=B` (project derives from
`checkpoint.cwd`). Violates R4 §Acceptance "extraction never attributes a memory to the wrong
project". Verify only covers the hook path, so it passed.

Fix direction: when `checkpoint.cwd` is set and scoping yields nothing, **skip extraction** for
that marker (advance as poison, log to candidate-errors). Keep the fallback only for checkpoints
without a cwd. Add a verify case for the mixed-usage scenario.

### F2. Secret-masking key rule is exact-match; common env names escape (medium)

`src/sanitize.ts` `SECRET_KEY` uses `^(apikey|secretkey|...)$` after stripping `-`/`_`, so
`OPENAI_API_KEY` → `openaiapikey` and `AWS_SECRET_ACCESS_KEY` → `awssecretaccesskey` do **not**
match, and the free-text `maskSecrets` rules only catch `key: value` shapes inside a single
string — a JSON field `{"OPENAI_API_KEY": "sk-..."}` passes unmasked.

Fix direction: switch the key rule to suffix matching (e.g. `/(apikey|accesskey|secretaccesskey|
secretkey|secret|token|...)$/`) so vendor-prefixed env names are caught. Extend the offline verify
masking case with `OPENAI_API_KEY` / `AWS_SECRET_ACCESS_KEY` field shapes.

### F3. `begin_turn`'s usefulness echo path is disconnected (minor)

`src/index.ts` `begin_turn` instructs the agent to echo recalled ids via
`finish_task(usedMemoryIds)`, but `markSuccessfulUse` only credits ids ∩ the **session's**
`recalledMemoryIds`, and `begin_turn` creates no session — echoed ids are silently dropped unless
`start_task` happened to recall the same ones.

Fix direction (pick one): register `begin_turn` recalls into the newest active session's
`recalledMemoryIds`, or drop the echo instruction from `begin_turn`'s output. Align the Q3 wording
either way.

### F4. Hook recall query does not unwrap sanitized long prompts (minor)

`src/hook.ts` `eventText`'s `findString` only matches string values; a >4000-char prompt is
sanitized into `{truncated, preview}` before the smart handler runs, so the recall query falls back
to `JSON.stringify(payload)` noise. `checkpoints.ts` (`userAuthoredText`) and `store.ts`
(`previewText`) already solve this — reuse one of them for the prompt/message fields.

### F5. hooks/README claims harness fallbacks the runner no longer has (docs)

`hooks/README.md` final paragraph: "also accepts `SELF_IMPROVE_HARNESS` or a JSON payload field
such as `harness`" — `src/hook.ts` now reads `process.argv[3]` only. Fix the paragraph (or restore
the fallbacks; the argv-only simplification is fine, the doc just must not lie).

### F6. MCP server `instructions` predate the hook redesign (docs)

`src/index.ts` server `instructions`: "Prefer automatic lifecycle hooks when installed as a Codex
plugin" — hooks no longer run lifecycle (sessions are agent-explicit per R4 design decision).
Agents reading MCP instructions get steered wrong. Rewrite the string to match the boundary:
hooks log+inject; `start_task`/`finish_task`/`remember` are the agent's calls.

## Residual risks (design-accepted, no action)

- Hook-only usage without any MCP tool call never drains or rotates (inherent to lazy drain;
  `process_pending` exists as the manual valve).
- A long Ollama outage parks retryable markers, deferring rotation past the cap (documented
  data-loss-prevention-first choice at the deferral site).
- Two processes racing a stale-lock steal can briefly double-hold (documented ponytail comment;
  locked sections are sub-ms file IO).
- `accept_candidate` crash between memory creation and candidate stamping can duplicate the memory
  on retry (at-least-once; conflict gate absorbs).
