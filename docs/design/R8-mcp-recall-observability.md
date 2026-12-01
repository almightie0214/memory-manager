# R8 — MCP Recall Observability

> Origin: dogfood observability review (2026-07-02). The hook path leaves `MemoryInjection`
> evidence for every injection, but the MCP path's recall trail is asymmetric: `start_task` and
> `begin_turn` record recalled ids on the session record, while standalone `recall`,
> `search_lessons`, and `self_reflect` calls leave **no trace at all**. Dogfood questions like
> "what did retrieval serve over time", "how often does recall return nothing", and "hook vs MCP
> recall mix" cannot be answered from the store. R8 unifies observability without touching any
> credit semantics.

## Design decisions

- **Observability only — never credit.** The new event is a log, not evidence. The MCP credit
  path stays the session-intersection gate (`finish_task(usedMemoryIds)` ∩
  `recalledMemoryIds`); the hook credit path stays `MemoryInjection` ∩ echo. A distinct event
  name (`McpRecall`, not `MemoryInjection`) makes it structurally impossible for drain's
  echo-intersection to consume it.
- **MM-internal events stay out of extraction windows.** Introducing another self-generated
  event type makes the existing pollution visible: `MemoryInjection` (and now `McpRecall`)
  are MM's own bookkeeping, not conversation evidence — a local LLM extracting "durable
  memories" from them would be reading MM's diary. Extraction windows filter both types out.
  Correction scanning and the design-decision detector already only inspect `UserPromptSubmit`
  events, so they need no change.
- **Sanitize like the hook does.** Query text is user/task content; it goes through the same
  size-cap + secret-masking pass (`sanitizeEventPayload`) before persisting.

## Requirements

### O1. Search-serving MCP tools emit one `McpRecall` raw event per call

`recall`, `search_lessons`, `self_reflect`, `begin_turn`, `start_task` append (via the existing
`appendRawEvent` path — lock, id, rotation included):

```json
{
  "event": "McpRecall",
  "tool": "begin_turn",
  "query": "<sanitized, size-capped>",
  "returnedMemoryIds": ["..."],
  "scores": [0.61, 0.43],
  "filters": { "project": "...", "harness": "...", "tags": [], "kinds": [] },
  "sessionId": "<MCP TaskSession id, start_task only>",
  "harness": "...", "cwd": "<server cwd>", "receivedAt": "..."
}
```

Zero-result calls are logged too (`returnedMemoryIds: []`) — the dead-recall rate is one of the
metrics this exists for. Emission is fail-open: a log-write failure must not fail the tool call
(log to `candidate-errors.jsonl` like other best-effort paths).

### O2. Extraction windows exclude MM-internal event types

`extractFromCheckpoint`'s window filter drops events whose `event` is `McpRecall` or
`MemoryInjection` before building the candidate prompt. Evidence `eventIds` reference only the
remaining conversation events. (Echo-intersection evidence gathering keeps reading
`MemoryInjection` — that is its purpose; only the LLM extraction window is filtered.)

### V. Verification

- offline: `McpRecall` event shape; query sanitization (secret-shaped input masked, long input
  capped); zero-result logging.
- integration: each of the five tools emits exactly one event per call with correct
  `returnedMemoryIds`; extraction window built over a mix of conversation + `McpRecall` +
  `MemoryInjection` events contains only conversation events; recall-log failure does not fail
  the tool call.

## Scope boundaries

- No dashboards/aggregation tooling — the JSONL is the interface; metrics are computed ad hoc.
- No retention change: `McpRecall` events ride the existing event-log cap/rotation (C4).
- No credit-path changes of any kind.

## Acceptance

- After a `begin_turn` and a bare `recall` in a fresh store, `hook-events.jsonl` contains two
  `McpRecall` events answering "what was served, with what scores, for what query".
- A checkpoint window spanning those events extracts candidates from conversation events only.
- `verify` and `verify:offline` green with the new cases.
