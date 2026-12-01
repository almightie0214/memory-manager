# R9 — Extraction Context Budget (No Silent Truncation)

> Origin: 2026-07-02 dogfood setup review. `generateJson` posts to Ollama without
> `options.num_ctx`, so the runner loads with the model's default context (typically 4096). The
> extraction prompt embeds up to 50 sanitized events as JSON and the correction prompt embeds 20 —
> tens of thousands of tokens are possible, and Ollama **silently drops the oldest prompt tokens**
> past `num_ctx`. Extraction then runs over an invisibly amputated window: candidate quality
> degrades with no error, no log, and no way to tell from the output. Fixed proactively rather
> than diagnosed out of degraded dogfood data.

## Design decisions

- **Fixed context, trimmed prompt — not dynamic context.** Ollama reloads the runner when
  `options.num_ctx` changes between calls; sizing the context per prompt would thrash a model
  reload on every drain. Instead `num_ctx` is a fixed env-configured value and the prompt is
  deterministically trimmed to fit it. Default 8192: ornith:9b weights (5.6GB) + 8k KV cache fits
  the current 11GB-VRAM card with room; machines with more VRAM raise the env.
- **Trim loudly, never silently.** The window drops **oldest events first** (newest context is
  closest to the checkpoint) and the prompt states the omission explicitly
  (`"[N older events omitted to fit the context budget]"`). Evidence `eventIds` reference only
  the events actually included — a candidate must never cite evidence the model never saw.
- **Conservative token estimation, no tokenizer dependency.** Events are heavily Korean; the
  usual chars/4 heuristic underestimates CJK badly. Use a documented conservative constant
  (≈ chars / 2.5) — overestimating shrinks the window slightly, underestimating reintroduces the
  silent truncation this milestone exists to kill.

## Requirements

### N1. `generateJson` passes explicit Ollama options

`generateJson` gains an options argument forwarding `num_ctx` (and a bounded `num_predict` for
the response reserve) into the `/api/generate` body. Callers that pass nothing keep today's
behavior.

### N2. Extraction window fits a fixed budget

- New config: `SELF_IMPROVE_EXTRACT_CTX` (default 8192, min 2048). Prompt budget =
  `num_ctx − RESPONSE_RESERVE` (1536).
- `extractFromCheckpoint` trims the (already harness/cwd-scoped, ≤50-event) window oldest-first
  until the estimated prompt tokens fit the budget. If even the single newest event exceeds the
  budget, extract from that one event truncated-by-note rather than failing.
- The dropped count is stated inside the prompt text, and `evidence.eventIds`/`windowStart`
  reflect only the included events.
- The extraction call passes `num_ctx = SELF_IMPROVE_EXTRACT_CTX` and
  `num_predict = RESPONSE_RESERVE`.

### N3. Correction scan gets the same treatment

`scanCorrection`'s 20-event context window trims to the same budget with the same omission note,
and its `generateJson` call passes the same options.

### V. Verification

- offline: token estimator monotonicity + CJK-heavy string sizing; oversized synthetic window →
  prompt fits budget, oldest events dropped, omission note present, `eventIds` exactly the
  included set; options plumbed into the request body (assert against a stub server in
  integration if body capture is not possible offline).
- integration: extraction over an oversized window produces candidates whose evidence resolves
  to only-included events; `num_ctx` visible in the stub-captured request.

## Scope boundaries

- No tokenizer dependency, no per-model context detection (future trigger: if the constant
  proves too lossy in dogfood, swap the estimator, not the architecture).
- No change to the event sanitize caps (P1) — those bound single events; this bounds the window.

## Acceptance

- With `SELF_IMPROVE_EXTRACT_CTX=2048` and a window far exceeding it, extraction still runs,
  the prompt contains the omission note, and no evidence id points at an omitted event.
- `verify` and `verify:offline` green with the new cases.
