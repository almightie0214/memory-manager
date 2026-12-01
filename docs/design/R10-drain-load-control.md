# R10 — Drain Load Control (Bounded, Coalesced, Herd-Free)

> Origin: 2026-07-02 live incident. A relay worker's `start_task` stalled ~16 minutes: the tool's
> entry `drainPending()` met a day's checkpoint backlog (23 markers) and ground through it one
> LLM extraction per checkpoint — on a mis-sized model each call burned its full 60s timeout.
> Not a deadlock (offsets kept advancing); a throughput multiplication:
> **checkpoint-per-turn (Claude fires Stop every turn, not per session) × one LLM call per
> checkpoint × unbounded drain per tool call × several MCP servers draining concurrently.**
> The model size was fixed same-day (ornith:9b); this milestone fixes the three structural
> factors so no future backlog can hold a tool call hostage.

## Design decisions

- **A tool call buys a bounded amount of derivation, never the whole backlog.** Lazy drain's
  contract becomes: each `start_task`/`begin_turn`/`finish_task` entry drains at most a budgeted
  number of LLM extractions; the remainder waits for the next drain. `process_pending` remains
  the explicit "drain it all" valve (it loops until empty — that's its job).
- **Extraction density must match evidence density, not checkpoint density.** Claude Code emits
  `Stop` per **turn**, so hook_stop checkpoints arrive far denser than the design's original
  "session end" assumption. Consecutive pending checkpoints of the same (harness, cwd) stream
  describe one continuous evidence span — extracting each slice separately multiplies LLM calls
  without adding information. Coalescing extracts **once per stream** over the merged span.
  Strong-echo credit is the opposite: it is per-checkpoint semantics (each Stop may carry its own
  `recallPointer`/`usedMemoryIds`/`sessionOutcome`) and costs no LLM — it stays per-checkpoint.
- **One drainer at a time across processes.** In-process coalescing already exists
  (`this.draining`); cross-process, several MCP servers (parallel waves + interactive sessions)
  can all start grinding the same backlog, serializing behind one Ollama and stacking timeouts.
  A non-blocking drain lock makes every other process **skip** its drain instantly — someone is
  already on it, the tool call proceeds at zero derivation cost.

## Requirements

### D1. Per-drain extraction budget

- New config `SELF_IMPROVE_DRAIN_BUDGET` (default 3, min 1): the maximum number of **LLM
  extraction calls** one `drainPending()` invocation performs. Checkpoint advances that cost no
  LLM (empty windows, coalesced markers, echo-credit processing) do not consume budget.
- When the budget is exhausted with markers still pending, the drain persists its offsets and
  returns normally — no error; the next drain continues.
- `process_pending` loops drain rounds until nothing is pending, and reports how many
  checkpoints/extractions it processed.

### D2. Stream-coalesced extraction, per-checkpoint credit

- Within the pending range, consecutive checkpoints sharing (harness, cwd) coalesce: only the
  **newest** of the run gets an LLM extraction, its window spanning from the last processed
  boundary of that stream to itself. The older markers advance without extraction, annotated as
  coalesced (visible in logs, not silent).
- The strong-echo consumption step (R6 H3 / R7 E2 — `recallPointer`/`usedMemoryIds`/
  `sessionOutcome` ∩ evidence → `markSuccessfulUse`, echo-file collection, veto) still runs for
  **every** hook_stop checkpoint individually, before its marker advances.
- Evidence metadata of the coalesced extraction (`eventIds`, `windowStart`/`windowEnd`)
  reflects the merged span; the R9 context budget then applies to that span as usual.

### D3. Cross-process drain mutual exclusion (skip, don't wait)

- A dedicated drain lock (same mkdir + meta.json + stale-steal infrastructure as the write lock,
  separate path `.drain.lock`; stale threshold generous enough for a budgeted drain round, e.g.
  5 minutes) is acquired non-blocking at `drainPending()` entry.
- If the lock is held, the drain **returns immediately** — no waiting, no retry loop. The tool
  call proceeds; the holder is doing the work.
- `process_pending` may wait-and-retry briefly (it exists to drain), but still respects the
  stale-steal path.

### V. Verification

- offline: budget counting (LLM-costing vs free advances); coalescing collapses k same-stream
  pending markers into one extraction while the echo step runs k times; drain lock skip
  (second store instance's drain returns immediately while first holds the lock).
- integration: a backlog larger than the budget drains across multiple tool calls with offsets
  advancing monotonically and no marker lost; a coalesced span's candidates cite evidence across
  the merged window; `process_pending` clears everything in one call.

## Scope boundaries

- No background daemon, no timers — lazy drain stays lazy; this bounds and deduplicates it.
- No change to retryable/poison semantics or offset atomicity.
- Checkpoint **generation** density (hook_stop per turn) is untouched — turn-level Stops still
  matter for echo credit; only their extraction cost is coalesced.

## Acceptance

- With a 20-checkpoint single-stream backlog and default budget, a `start_task` returns after at
  most 3 extraction calls' worth of latency, and repeated drains converge the offset to the end.
- k consecutive same-stream hook_stops with echoes produce k credit applications and exactly one
  extraction.
- Two concurrent drains never both extract; the loser returns without blocking its tool call.
- `verify` and `verify:offline` green with the new cases.
