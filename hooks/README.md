# Lifecycle Hooks

These hooks call `dist/hook.js` for agent lifecycle events.

The hook runner is a fail-open logger that injects. It writes every event to the
raw event log, and in `smart` mode a `UserPromptSubmit` also runs a promoted-only recall.
Instead of pushing the whole recall block into the prompt, it **pulls**: it writes the block to
a file under the data dir and prints only a one-line pointer for the harness to inject (recall is
bounded to 3s — on timeout or error it prints nothing and exits 0).
Hooks never create sessions or durable memories: sessions are agent-owned (`start_task`)
and durable memories require an explicit `remember`.

## Recall injection: pointer + context file (pull, not push)

On a `smart` `UserPromptSubmit` with recall hits, the hook mints a per-prompt `<nonce>` and:

1. Writes `<dataDir>/context/<nonce>.md` — a recall manifest plus a `## Usage Echo` section naming
   the echo path. The worker follows the pointer, reads the file, and (on success) appends the ids it
   actually consulted, one per line, to `<dataDir>/echo/<nonce>`:

   ```markdown
   # Self-Improvement Context

   - <title>: <action || lesson || summary>
   ...

   ## Repo Knowledge
   Ranked docs from this repo (the repo is the source of truth) — read the file before relying on its one-line summary:
   - docs/knowledge/<file>.md — <summary>
   ...

   ## Recalled Memory IDs
   <id1>, <id2>, kn:docs/knowledge/<file>.md

   ## Usage Echo
   If this task ends successfully and you actually consulted any memory above,
   append the ids you used (one per line) to: <dataDir>/echo/<nonce>
   Also append kn:docs/knowledge/<file>.md (repo-relative) for any docs/knowledge/ doc you actually consulted this session but was NOT served above.
   ```

### R11 Repo Knowledge: a second recall corpus, one echo channel

R11 adds a per-project **knowledge index** (the repo's `docs/knowledge/` docs) as a second recall
corpus that the hook ranks alongside promoted memories. When it has hits, the context file grows a
`## Repo Knowledge` section, and each hit joins the manifest and injected-id set as a **`kn:<repo-relative-path>`**
id (e.g. `kn:docs/knowledge/foo.md`) — the same `## Recalled Memory IDs` list, the same echo file, one
channel. With **zero** knowledge hits every byte is identical to pre-R11 (no section, no `kn:` ids).

The **miss channel** rides the extra Usage Echo line above, and only when this repo has a warmed
knowledge corpus (a `kn:` hit *or* the corpus is present but ranking served none this call — the
survivorship case the miss metric exists for). It invites the worker to echo `kn:` paths it consulted
via its own digging that ranking did *not* surface, so top-k coverage (hit vs miss) is measurable.
`kn:` echoes are normalized to repo-relative form before classification.

2. Prints the stdout pointer line — the harness injects it verbatim (one line, plus the R14
   knowledge-served marker below when this call served repo knowledge):

   ```
   Memory context: <absolute context path> — read it before working; it lists recalled memories and how to echo the ids you use.
   ```

   **R14 knowledge-served marker.** When (and only when) this call actually served a `## Repo
   Knowledge` section, the hook prints one more stdout line right after the pointer:

   ```
   mm-knowledge-served: <k>
   ```

   `<k>` is the count of `kn:` docs served this call (always ≥ 1). With no repo knowledge served the
   line is **absent** — never `k=0` — so a corpus-less repo's stdout stays byte-identical to pre-R14.
   It is an in-band relay signal, not new evidence (the `MemoryInjection` event already carries the
   `kn:` ids): an old relay injects it verbatim (harmless), a newer relay strips it and may gate on it
   (e.g. demote its own knowledge menu when this repo's corpus is already being served); its
   **absence** means no signal, so the relay fails open and keeps its menu.

3. Appends a `MemoryInjection` evidence event carrying `injectedMemoryIds`, `echoNonce` (= nonce), and
   `contextPath`, binding evidence ↔ context ↔ echo so the drain can gate credit on injected ∩ echoed.

**Fail-open ordering:** context file first, pointer only if that write succeeded (never a dangling
pointer), evidence last. A worker sandbox that cannot read the data dir degrades silently: no read →
no echo → no credit, and the injection evidence is still logged.

**Sandbox note:** workers need read access to `<dataDir>` (an absolute path outside any repo — no
dirty worktrees, no cwd collisions between concurrent sessions) to follow the pointer.

**Note for relay:** M81's injection step is unchanged — stdout → prompt, verbatim (now a one-liner,
not a block). Its capture step (attaching `usedMemoryIds`/`sessionOutcome` to `Stop`, below) stays
optional corroboration. For **parallel waves** (two worker sessions on the same harness+cwd at once),
the driver SHOULD also return the injected pointer line back on the `Stop` payload as `recallPointer`,
**verbatim as opaque bytes** — hold the string you injected and echo it, do not parse it. MM extracts
the nonce because the pointer format is MM's own; the driver stays decoupled and outcome binding never
falls back to the serial-assumption temporal window (see the binding ladder below).

The installer rewrites `.mcp.json` and `hooks/hooks.json` with absolute paths
for the installed plugin directory so hooks keep working from any session cwd.

Pass the event name as the first argument and the harness name as the second:

```powershell
node "~/plugins/self-improvement-memory/dist/hook.js" UserPromptSubmit codex
node "~/plugins/self-improvement-memory/dist/hook.js" UserPromptSubmit claude
```

The harness is read from `process.argv[3]` only — there is no `SELF_IMPROVE_HARNESS`
or payload-field fallback. If the second argument is omitted, the harness is left
unset on the recorded event.

## Usefulness echo: two channels, one resolved set

The worker's used ids reach the drain over **two channels**, and each advancing `hook_stop` credits the
**union** of both once — scoped to the injections that Stop is entitled to speak for (its **resolved
set**, chosen by the binding ladder below):

- **File echo (channel B, driverless).** The worker appends the ids it consulted to
  `<dataDir>/echo/<nonce>` (the path its context file named). Parsing is tolerant: one id per line,
  whitespace trimmed, blank lines dropped; unknown ids simply fail the intersection below. This channel
  needs no driver.
- **Stop payload (channel A, R6, unchanged).** An external driver MAY additionally attach the ids to
  the `Stop` event payload:

  ```json
  { "usedMemoryIds": ["<id>", "..."], "sessionOutcome": "success" }
  ```

  Channel A counts **only** when `sessionOutcome` is `"success"`.

**Credit** = (file echo ∪ Stop-payload echo) **∩** the ids the hook actually injected (the
`MemoryInjection` evidence events in the resolved set) → one `markSuccessfulUse` per Stop. Ids echoed but
never injected credit nothing; injections never echoed credit nothing. Crediting reuses the same
`markSuccessfulUse` as the MCP path's `finish_task(usedMemoryIds)` (`usefulness += 1`,
`archiveCandidate` cleared) — no new counters.

**`kn:` entries are classified, not credited.** A `kn:` id is a repo doc, not a memory, so it never
reaches `markSuccessfulUse` — promotion state is untouched. Instead each `kn:` echo is scored onto the
knowledge index **named by its injection's own cwd** (never "whichever index holds the path"), resolved
through the same project-identity rule: manifest ∩ echo → `useCount` (hit), echo − manifest → `missCount`
(miss). Both counters are observability-only. Classification rides the same resolved set as memory
credit, so the `sessionOutcome: "error"` veto below discards a session's `kn:` hits/misses along with
its memory credit.

**Binding ladder (nonce-first).** Parallel waves break a purely temporal window — two interleaved
sessions on the same harness+cwd would cross-bind, so one session's outcome would credit or veto the
other's echoes. An advancing Stop resolves its injections by explicit key first, and only falls back to
time when it has none:

1. **`recallPointer` (strongest).** The Stop payload carries the injected pointer line echoed back
   verbatim as opaque bytes. MM extracts every `context/<nonce>` the string names (match-all — a
   concatenated multi-pointer string binds every nonce; typically exactly one) and binds those nonces.
   The driver never parses the pointer, so MM can change its wording, directory layout, or filename
   convention without any driver change.
2. **Shared harness `sessionId`.** `MemoryInjection` events whose `sessionId` equals the Stop event's
   session id (Claude Code's `session_id`). The hook stamps `sessionId` on the evidence from the
   triggering prompt payload; the Stop carries the same id. Automatic — no driver cooperation.
3. **Temporal Stop-to-Stop window (fallback, only when neither key is present).** `MemoryInjection`
   events since the *previous* `hook_stop` (same harness+cwd, live + archive), so a mid-session
   `PreCompact` cannot split the window. This rung keeps the serial-sessions assumption; parallel-safe
   operation requires rung 1 or 2.

Rung 1 and 2 scope both credit **and** veto to exactly this session's set, so a parallel wave never
cross-credits or cross-vetoes.

- **`sessionOutcome`** — `"success" | "error"`. `"error"` is a control-plane veto: the **resolved set**
  credits **nothing** (even an honest file echo) and its echo+context files are deleted uncredited
  (logged). The veto's blast radius is exactly the resolved set — never another session's echo. An
  **absent** outcome is not an error — channel A stays silent, but the **file echo still credits** on its
  own.
- **Lifecycle.** Credit fires at-most-once, only when the drain advances the `hook_stop` offset; then the
  consumed nonces' echo + context files are deleted. A crash between credit and delete can double-credit
  once — accepted over losing an honest echo. A resolved nonce whose **echo file is not written yet** is
  left pending — a multi-Stop harness (Claude Code fires `Stop` per turn) may resolve the same nonce
  repeatedly before the worker echoes, so a nonce is consumed only by echo processing, veto, or TTL, never
  by a Stop that merely resolved it. Orphaned or abandoned files (no injection, or no closing Stop) older
  than the TTL (`SELF_IMPROVE_ECHO_TTL_MS`, default 7 days) are swept on drain and logged, so neither
  `context/` nor `echo/` accumulates.
