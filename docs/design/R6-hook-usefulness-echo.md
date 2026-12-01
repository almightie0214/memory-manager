# R6 — Hook-Path Usefulness Echo (Worker Echo, Strong Signal)

> Origin: auto-relay M81. The MCP path already closes the usefulness loop (R4-T06 Q3 + R5 F3:
> recalls register into the session, `finish_task(usedMemoryIds)` credits through the
> session-intersection gate). The hook path could not: the injected block carries no memory ids
> and hooks create no session, so a worker had nothing to echo.
>
> Revision note: an earlier draft of this milestone deferred the strong signal and specified a
> weak presence-in-successful-session signal (`weakUsefulness`). That is **superseded** — the
> product decision is that strong-signal reception must exist from the start, and relay has built
> the worker-side channel. No weak counter is introduced.

## The channel (end to end)

1. **MM (this milestone):** the hook's injected block exposes a memory id manifest, and the hook
   records what it injected as an append-only `MemoryInjection` raw event (MM's own evidence).
2. **Worker (relay AGENTS.md §Scope 3-d):** writes only the ids it actually consulted to
   `.relay/used_memories`. Unlike `last_session`, absence is not an error — not writing when
   nothing was used *is* the honest signal.
3. **relay:** at capture, if the file exists, attaches its ids to the Stop payload and deletes the
   file — fail-open, independent of queue advancement.
4. **MM drain (this milestone):** validates the echoed ids against its own injection evidence and
   credits the intersection via the existing `markSuccessfulUse`.

Dependency safety: until MM exposes ids (step 1), workers have nothing to write, so steps 2–4 are
naturally inactive. Relay can build in order now; the loop closes the moment MM's id exposure
lands.

## Design decisions

- **One vocabulary, one semantic.** The Stop-payload field is `usedMemoryIds` — the same name and
  meaning as the MCP path's `finish_task` parameter, and it feeds the same `markSuccessfulUse`
  (usefulness += 1, clears `archiveCandidate`, Q4 mirror refresh). No new
  counters, no new boost terms. Epistemically this is self-reported use in a successful task —
  the same rung the MCP path stands on — so it earns the same credit, not more.
- **The intersection gate survives without sessions.** MM validates claims against what it
  actually injected (injected set = credit upper bound). The `MemoryInjection` event is the
  session-`recalledMemoryIds` equivalent for the hook path; ids echoed but never injected credit
  nothing, and so do injections never echoed.
- **Success gating stays.** `markSuccessfulUse` means *successful* use (MCP path credits only
  `completed` sessions). The Stop contract therefore carries `sessionOutcome`, and only
  `"success"` credits. Relay reads the worker's `last_session` declaration before constructing
  the Stop payload, so it has this. Absent outcome → no credit (strict; never guess success).
- **Evidence window is Stop-to-Stop, not checkpoint-to-checkpoint.** A `PreCompact` checkpoint
  mid-session must not split the evidence window and orphan an honest echo: at credit time, the
  injection evidence is gathered from events since the previous **`hook_stop`** checkpoint (same
  harness+cwd scope as P8), reading live + archive (`readWithArchive`) so mid-session rotation
  cannot drop evidence.
- **No LLM on this path.** Crediting is pure log arithmetic, but it applies at the same
  checkpoint-offset advance as extraction to stay at-most-once.

## Requirements

### H1. Hook block exposes memory ids

The smart `UserPromptSubmit` injection block gains a single compact manifest (the same Q3 pattern
`begin_turn` uses):

```
## Recalled Memory IDs
<id1>, <id2>, ...
```

No per-line id prefixes; the block stays short. This manifest is the parse source for workers
writing `.relay/used_memories`.

### H2. Hook records injection evidence

Immediately after printing the block, the hook appends one raw event:

```json
{ "event": "MemoryInjection", "injectedMemoryIds": ["..."], "harness": "...", "cwd": "...", "receivedAt": "..." }
```

Append-only via the existing `appendRawEvent` path (id/lock/sanitize included). The hook stays
fail-open: an evidence-write failure is logged to hook-errors and never blocks stdout that was
already emitted.

### H3. Stop-payload strong-echo contract (consumed at drain)

External drivers MAY attach to the `Stop` event payload:

```json
{ "usedMemoryIds": ["..."], "sessionOutcome": "success" }
```

- `sessionOutcome`: `"success" | "error"`. Only `"success"` credits. Either field absent → no
  credit, and that is not an error (empty echo is honest).
- Consumption: when the drain advances a `hook_stop` checkpoint (success **or poison** — never on
  a retryable break, preserving at-most-once), it gathers the union of `MemoryInjection`
  `injectedMemoryIds` from events since the previous `hook_stop` checkpoint (same harness+cwd,
  live + archive), computes `usedMemoryIds ∩ evidence`, and calls `markSuccessfulUse` on the
  intersection.
- Idempotency: credit applies only at the moment the checkpoint offset advances past the marker,
  so a retryable Ollama outage that re-runs the marker later cannot double-credit.

### H4. Credit semantics — reuse, don't fork

The intersection feeds the existing `markSuccessfulUse` unchanged: `usefulness += 1`,
`archiveCandidate`/`archiveReason` cleared, mirrors refreshed (Q4). No schema
changes to `AgentMemory`.

### H5. Document the contract

`hooks/README.md` gains a "Stop payload contract" section: field names, `success`-only crediting,
the intersection rule, the Stop-to-Stop evidence window, and a note that the block's
`## Recalled Memory IDs` manifest is the worker's parse target.

### V. Verification

Folded per-task (TDD per the session contract):

- offline: manifest line format; `MemoryInjection` event shape; hook fail-open when the evidence
  write fails.
- integration: end-to-end inject → Stop with `usedMemoryIds`+`sessionOutcome:"success"` → drain →
  exactly the intersected ids gain usefulness (and `archiveCandidate` clears); unechoed injections
  and unevidenced echoes credit nothing; `sessionOutcome:"error"` or absent credits nothing;
  a `PreCompact` between injection and Stop does not orphan the echo (Stop-to-Stop window);
  a retryable outage before the marker does not double-credit after recovery.

## Scope boundaries

- Worker-side (`.relay/used_memories`) and relay-side (capture → Stop payload) are relay's build
  (their M81); MM's interface is exactly the H3 payload fields and the H1 manifest.
- No decay/auto-archive changes.
- No verification of *actual* use beyond the intersection gate — the echo is self-reported use,
  same as the MCP path (see 2026-07-02 discussion: presence < claimed use < actual use < causal
  contribution; this system stands on "claimed use in a successful task" for both paths).

## Acceptance

- A hooked, MCP-less worker session whose driver echoes consulted ids on a successful Stop
  produces `usefulness ≥ 1` (and cleared `archiveCandidate`) on exactly the
  injected-and-echoed memories after the next drain — and on nothing else.
- `verify` and `verify:offline` green with the new cases.
