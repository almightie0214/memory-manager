# R14 — knowledge-served stdout signal (relay menu-demotion fallback prerequisite)

> Origin: auto-relay M100 §Non-Goals pins the M9 learning-menu demotion to a machine signal —
> "MM이 지식 섹션을 실제로 실었다는 기계 신호를 relay가 확인했을 때만 전수 메뉴를 생략"
> (demotion = fallback, not deletion; the full menu is the fail-open recall channel when MM is
> down or cold). Echo evidence (2026-07-06, auto-relay M129 §배경: hit 36 / ranking-miss 51)
> is being cleaned by contract pinning; once sustained miss ≈ 0, relay needs a per-call,
> machine-readable "the `## Repo Knowledge` section was actually served" signal to gate the
> menu omission on. Today the recall stdout is a single prose pointer line that relay treats
> as opaque bytes — there is nothing to gate on. Agreed sequence (M129 §배경): this signal
> lands after the A-series (done 2026-07-06); relay-side consumption is auto-relay M130
> (strip + observe now, menu omission later under M100's evidence gate).

## Design decisions

- **In-band stdout marker line, not a flag or side channel.** The hook already returns exactly
  one stdout line (the context-file pointer, R7-E1); the signal is a second, fixed-prefix line.
  An old relay pastes it verbatim into the prompt's advisory recall section (harmless, self-
  describing); the new relay (M130) strips it before injection. Absence of the line = no signal
  = relay keeps the full menu — fail-open in both directions, no coordinated deploy, no CLI
  flag negotiation.
- **Emitted only when the section was actually served.** The marker rides iff the context file
  contains a `## Repo Knowledge` section (`knowledge.length > 0`). Never `k=0`: a call that
  serves no knowledge emits no marker, preserving R11-T02's byte-identity pin for corpus-less
  repos (their stdout stays exactly the pre-R11 single pointer line).
- **No new event.** `evidenceEvent.injectedMemoryIds` already carries the served `kn:` ids, so
  served-rate is derivable from events.jsonl; the marker exists solely as the relay-facing
  in-band gate. No schema change to MemoryInjection.

## Requirements

### S1. Marker line

- Format (the single source of truth for both repos; auto-relay M130 references this section):
  one line, `mm-knowledge-served: <k>` where `<k>` is the number of `kn:` docs in the served
  `## Repo Knowledge` section (integer ≥ 1), printed on its own stdout line after the pointer
  line.
- Emitted iff the built context file contains the `## Repo Knowledge` section. No section →
  no line (never `k=0`).
- Implementation stays in the pure seam: `buildRecallInjection` (src/checkpoints.ts) exposes
  the marker alongside `pointer` (shape at the worker's judgement — e.g. a nullable `marker`
  field), and the hook entry (src/hook.ts) prints it after the pointer. Consumers of `pointer`
  other than the hook print path are unaffected.

### V. Verification

- verify-offline asserts, via `buildRecallInjection`: (a) knowledge served → marker line
  `mm-knowledge-served: <k>` with the exact count; (b) zero knowledge + corpus available →
  no marker; (c) zero knowledge + no corpus → byte-identical artifacts to pre-R14 (the
  existing R11 byte-identity pin extended to cover the marker's absence).
- Existing pointer/nonce tests stay green: the marker line must not confuse
  `extractPointerNonces` (it contains no `context/<nonce>.md` path — assert).
