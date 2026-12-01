# R7 — File-Handoff Context & In-Band Echo (Harness-Agnostic Strong Signal)

> Origin: dependency review of R6 as built, then a coupling review of the injection itself.
> R6's Stop-payload channel couples the strong signal to a driver; the first R7 draft dissolved
> that with an in-band echo instruction but still **pushed** the whole recall block into every
> prompt. This revision switches the hook from push to **pull**: the block lands in a file under
> MM's own data dir, and the prompt receives a one-line pointer. The worker reads the file, works,
> and echoes used ids to the path the file names. MM's drain collects the echo; a driver's
> Stop-payload `sessionOutcome` (R6, unchanged) corroborates or vetoes when present.
>
> R6's channel is not removed: its control-plane-corroborated outcome remains the veto (E3).

## The channel (end to end)

```
driver/harness: MM hook 호출 (relay M81 그대로 — 변경 없음)
      ↓
MM hook:  회수 블록을 <dataDir>/context/<nonce>.md 로 쓰고,
          stdout엔 self-describing 포인터 한 줄만 출력
      ↓
harness:  hook stdout(포인터 한 줄)을 프롬프트에 주입 (기존 주입 메커니즘 그대로)
      ↓
worker:   포인터를 따라 파일을 읽고 → 참고하고 → 파일이 지시한
          <dataDir>/echo/<nonce> 에 실제 사용한 id를 기록 (성공 시에만)
      ↓
MM drain: echo 파일 수거 (window 닫힐 때) + Stop payload의 sessionOutcome으로
          성공/실패 도출 — "error"면 그 window의 echo를 veto
```

## Design decisions

- **Pull over push.** The prompt pays one line instead of the whole block. The worker reads the
  context file only when it chooses to — irrelevant recalls cost the prompt almost nothing, and
  the file can later carry richer content (full memory bodies, evidence) without prompt-token
  pressure. The honest trade: guaranteed visibility becomes opt-in reading — one more rung of
  worker compliance. Mitigations: the pointer line is self-describing (a capable worker follows it
  without any external contract), driver-side worker contracts (relay AGENTS.md: "주입 섹션이
  메모리 컨텍스트 파일을 가리키면 읽는다") reinforce it, and compliance is measurable in dogfood
  (MemoryInjection evidence with no matching echo).
- **Per-injection nonce, not a session id.** Hooks are sessionless by design (R4 D2/D9). The
  nonce is the identity that already binds context file ↔ `MemoryInjection` evidence ↔ echo file,
  and a fresh path per prompt gives correct freshness semantics (a session-keyed file rewritten in
  place invites "already read it" staleness). Harness session ids, when present in the payload,
  are already captured in the raw event for inspection.
- **Everything lives under dataDir.** Context and echo files are absolute paths outside any repo:
  no dirty worktrees (relay git safety), no cwd collisions between concurrent sessions.
- **Fail-open ordering.** Write the context file first; print the pointer only if the write
  succeeded; record evidence last (logged-not-thrown on failure, as today). A worker sandbox that
  cannot read dataDir degrades silently: no read → no echo → no credit, injection evidence still
  logged.
- **Credit semantics unchanged from R6/R7-v1.** Union per resolved set, intersection gate against
  `MemoryInjection` evidence, one `markSuccessfulUse` per Stop advance, Stop-payload
  `sessionOutcome:"error"` vetoes self-report. Self-reported success is MCP-path parity
  (`finish_task(status)` is also self-report).
- **Outcome→injection matching is nonce-first; the temporal window is only a fallback.** The
  Stop-to-Stop window assumes sessions are serial per (harness, cwd) — parallel waves break that:
  session A's outcome would bind session B's interleaved injections and echoes. The nonce is the
  identity that survives interleaving, so a Stop is bound to injections by explicit key first
  (an opaquely echoed pointer, or a shared harness session id), and the temporal window applies
  only to events carrying neither key (E2).
- **Drivers echo the pointer as opaque bytes; the parser lives with the format's owner.** A
  driver that parsed the nonce out of MM's pointer would couple its code to MM's path layout and
  wording — the exact coupling this milestone removes. Instead the driver holds the injected line
  as an opaque variable and returns it verbatim; MM extracts the nonce because the format is its
  own. MM can change directory layout, filename convention, or pointer phrasing without any
  driver change.

## Requirements

### E1. Hook writes the context file and prints a pointer

On a smart `UserPromptSubmit` with recall results, the hook:

1. Generates a nonce (uuid slice) and writes `<dataDir>/context/<nonce>.md`. The hook creates **both**
   `<dataDir>/context/` and `<dataDir>/echo/` at injection time (not lazily) so the Usage Echo path
   below is immediately writable — a worker may append with a bare shell redirect (`>`), which does not
   create parent dirs (2026-07-02 deploy smoke failed on a missing `echo/`):

   ```markdown
   # Self-Improvement Context

   - <title>: <action || lesson || summary>
   ...

   ## Recalled Memory IDs
   <id1>, <id2>

   ## Usage Echo
   If this task ends successfully and you actually consulted any memory above,
   append the ids you used (one per line) to: <dataDir>/echo/<nonce>
   ```

2. Prints exactly one stdout line (the harness injects it verbatim):

   ```
   Memory context: <absolute context path> — read it before working; it lists recalled memories and how to echo the ids you use.
   ```

3. Appends the `MemoryInjection` evidence event with `injectedMemoryIds`, `echoNonce` (= nonce),
   and `contextPath`.

If the context-file write fails, the hook prints nothing and logs to hook-errors (fail-open); the
pointer must never dangle. All work stays inside the existing recall budget path.

### E2. Drain binds outcomes to injections nonce-first, and collects file echoes

Echo files are consumed in the same drain step that advances a `hook_stop` checkpoint. Each
advancing Stop first resolves its **nonce set** — the injections it is entitled to speak for —
down this ladder:

1. **`recallPointer: string` in the Stop payload** — the injected pointer line echoed back
   **verbatim, as opaque bytes**. The driver holds the string it injected and returns it without
   looking inside; MM's drain extracts the nonce(s) with its own format's parser (every
   `context/<nonce>` occurrence in the string — typically exactly one, since a driver like relay
   runs one prompt per worker session, but extraction is match-all so a concatenated
   multi-pointer string still binds correctly). Strongest binding.
2. **Shared harness session id**: `MemoryInjection` events whose `sessionId` equals the Stop
   event's session id. The hook stamps `sessionId` on the `MemoryInjection` event (extracted from
   the triggering prompt payload when the harness provides one, e.g. Claude Code's `session_id`);
   the Stop event's own payload carries the same id. Automatic — no driver cooperation.
3. **Fallback — temporal Stop-to-Stop window** (same harness+cwd, live+archive), only when the
   Stop carries neither key. This rung retains the serial-sessions assumption and is documented
   as such; parallel-safe operation requires rung 1 or 2.

Then, per advancing Stop:

- Evidence = union of `injectedMemoryIds` over the resolved nonce set.
- Echo files `<dataDir>/echo/<nonce>` with nonce ∈ the resolved set are consumed now. Files whose
  nonce is resolved but which do not exist yet are **not** consumed or invalidated — multi-Stop
  harnesses (Claude Code fires Stop per turn) may resolve the same nonce repeatedly before the
  worker echoes; a nonce is only ever consumed by echo processing, veto, or TTL.
- Credit = (echo file ids ∪ Stop-payload `usedMemoryIds`) ∩ evidence → one `markSuccessfulUse`
  call. The Stop-payload channel stays at-most-once via checkpoint advance (R6 unchanged); the
  file channel is at-most-once via credit-then-delete.
- File parsing is tolerant: one id per line, whitespace trimmed, unknown ids fail the intersection.
- Lifecycle: credit, then delete the echo file **and its context file**. A crash between credit
  and delete can double-credit once — accepted over losing an honest echo; noted in code.
- Orphans: context/echo files are deleted on drain **only once their mtime age exceeds a TTL**
  (default 7 days, env-overridable), with a line in `candidate-errors.jsonl` — neither directory
  may accumulate. "Nonce matches no known injection" is NOT an immediate delete trigger: the E1
  fail-open ordering (writeContext outside the lock → print pointer → append `MemoryInjection`
  evidence) leaves a legitimate *fresh* context file with no matching injection for a race window,
  and deleting it immediately would dangle the pointer the worker was just handed. So orphan
  (no-injection) and abandoned (closing Stop never arrived) files are both swept by the single
  mtime>TTL gate. See `docs/knowledge/echo-orphan-sweep-must-be-ttl-gated-not-immediate.md`.

### E3. Corroborated outcome vetoes self-report

If an advancing Stop carries `sessionOutcome: "error"`, its **resolved nonce set** credits
nothing — the Stop-payload echo is ignored (R6 behavior) and the resolved echo files are deleted
uncredited (logged). Absent `sessionOutcome`, the file echo stands on its own. The veto's blast
radius is exactly the resolved set: under parallel waves it can never delete another session's
echo.

### E4. Document the handoff

`hooks/README.md`: replace the stdout-block description with the pointer-line contract, the
context-file format (manifest + Usage Echo section), the echo channel union/veto rules, the
nonce-first outcome-binding ladder (`recallPointer` > shared session id > temporal window), and the
sandbox note (workers need read access to dataDir; degradation is fail-open). Note for relay:
M81's injection step is unchanged (stdout → prompt, verbatim); its capture step remains optional
corroboration — and for parallel waves it SHOULD echo the injected pointer line back verbatim as
`recallPointer` (opaque bytes, zero parsing on the driver side) so outcome binding never falls
back to the serial-assumption window.

### V. Verification

- offline: context file contains block + manifest + echo instruction with dataDir-absolute paths;
  pointer line format; pointer suppressed when the context write fails; `MemoryInjection` carries
  `echoNonce`+`contextPath`; echo-file parser tolerance.
- integration: driverless end-to-end — inject (pointer + file) → worker-style file read + echo
  file write → Stop advance → exactly the injected∩echoed ids credited, context+echo files
  deleted; both channels for one Stop credit once; `sessionOutcome:"error"` deletes the resolved
  echo uncredited; **interleaved parallel sessions on the same harness+cwd** — two injections and
  two Stops interleaved, bound by `recallPointer` (and separately by `sessionId`) — credit each
  session's echo against its own evidence and outcome only; a Stop resolving a nonce with no echo
  file yet leaves it pending (multi-Stop harness case); window fallback still works when neither
  key is present; orphan TTL sweeps both directories.

## Scope boundaries

- MCP tool paths (`begin_turn`/`start_task`) keep returning content directly — they are explicit
  tool calls whose results belong in-band; no file handoff there.
- No changes to the R6 Stop-payload contract fields.
- No worker-side tooling; the pointer and the file are plain text.
- Retiring the Stop-payload echo entirely (if dogfood shows the file channel suffices) stays a
  future trigger.

## Acceptance

- A hooked session in a **driverless** harness whose worker follows the pointer → file → echo
  path produces `usefulness ≥ 1` on exactly the injected-and-echoed memories after the next
  drain — and on nothing else.
- The per-prompt context cost of the hook path is one pointer line, regardless of how many
  memories were recalled.
- A relay-driven session echoing through both channels credits each memory once;
  `sessionOutcome:"error"` credits nothing.
- Two sessions interleaved on the same harness+cwd (parallel wave) never cross-credit or
  cross-veto when either `recallPointer` or a shared session id is present.
- MM can change its pointer wording, directory layout, or filename convention without any driver
  change — the driver only ever handles the pointer as opaque bytes.
- `verify` and `verify:offline` green with the new cases; `context/` and `echo/` hold no files
  older than the TTL after a drain.
