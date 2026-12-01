# R12 — Extraction think-off (thinking models must not spend the JSON budget on reasoning)

> Origin: the extract model (`ornith:9b`, qwen35 arch, `thinking` capability) fails extraction
> with "Ollama returned invalid JSON" — 31 of 63 recorded extraction errors (2026-07-02~04,
> `candidate-errors.jsonl`). Mechanism, reproduced live 2026-07-04: a generate call returns
> `"response":"", "thinking":"...", "done_reason":"length"` — the model spends `num_predict`
> on its reasoning block and the JSON response comes back empty or truncated, so `JSON.parse`
> fails. Model choice is a user decision backed by comparison testing (ornith beat gemma-4b
> class on extraction quality — memory `2026-07-03-decision-mm-ornith9b-gemma-4b-thinking`);
> the fix is to disable thinking per request, not to switch models. (The sibling failure mode
> — 60s timeouts from a 256k-context runner — was an Ollama app setting, fixed operationally;
> no code.)

## Design decisions

- **`think: false` lives in `generateJson`, not per caller.** Every `generateJson` call is a
  `format:"json"` call, and thinking + JSON-format is pathological for any caller (reasoning
  drains `num_predict` before the constrained JSON is emitted). Both extraction call sites
  (candidate extraction, correction scan) inherit the fix with zero per-site wiring.
- **Fallback, not capability probing.** Whether a given Ollama version errors on `think:false`
  for a non-thinking model is version-dependent; probing `/api/show` per process is an extra
  round-trip that is wasted on the common case. Instead: send `think:false`; if the server
  rejects the request specifically because the model does not support thinking, retry once
  without the field and cache that decision per (host, model) in-process so later calls skip
  the field without a second rejected round-trip. Any other error propagates unchanged as
  `OllamaError`.
- **No new env knob.** `format:"json"` + think-off is the correct pairing for every extraction
  model we know of. Trigger for adding an override: a model that measurably extracts better
  WITH thinking enabled under a raised `num_predict`.
- **`num_predict`/`RESPONSE_RESERVE` unchanged.** 1536 tokens is ample for candidate JSON once
  reasoning stops eating it; raising the reserve would just re-shrink the R9 window budget.

## Requirements

### J1. Think-off generate

- `generateJson` includes `"think": false` in the request body (top-level field, alongside
  `format`/`options`).
- If the request fails with the server's model-does-not-support-thinking rejection, retry once
  without `think` and record (host, model) in an in-process skip set — subsequent calls omit
  the field directly. Errors other than that rejection propagate unchanged.
- The retry is transparent to callers: same return value, same `OllamaError` surface.

### V. Verification

- offline: request body carries `think:false` (stub server asserts the field); a stubbed
  does-not-support-thinking rejection triggers exactly one retry without `think` and the skip
  set makes the next call omit the field with no rejected round-trip; unrelated errors (500,
  invalid JSON, timeout) propagate unchanged with no retry.
- integration: live extraction against the configured extract model produces parseable
  candidate JSON from a well-formed checkpoint window (no invalid-JSON error), inside the
  existing generate timeout.

## Scope boundaries

- No model switch, no `num_predict`/`RESPONSE_RESERVE` change, no env override (trigger above).
- Drain retry semantics untouched — invalid-JSON poison advance stays as is; this change is
  about not producing the failure, not about reclassifying it.
- Backlog note (operational, not code): checkpoints drained before this lands lose their
  extraction to invalid-JSON poison advance permanently — hold `process_pending` runs on a
  fat backlog until R12 is deployed.

## Acceptance

- With a thinking-capable extract model: extraction request bodies carry `think:false` and a
  well-formed window extracts to parseable JSON (the live 2026-07-04 repro no longer occurs).
- With a non-thinking extract model: behavior identical to today after at most one fallback
  retry per (host, model) per process.
- `verify` and `verify:offline` green with the new cases.
