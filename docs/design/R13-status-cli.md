# R13 — MM status CLI (read-only live view: sticky GPU header + scrolling log tail)

> Origin: the pipeline runs silently in the background (hook append → drain → extraction on
> Ollama), so "what is MM doing right now, and what is the GPU doing" has no answer short of
> hand-reading four JSONL files. All the state already lives as flat files under `dataDir`
> (`pipeline-state.json`, `hook-events.jsonl`, `checkpoints.jsonl`, `memories.jsonl`,
> `*-errors.jsonl`), and GPU-side truth is one HTTP GET (`/api/ps`) plus one `nvidia-smi`
> invocation away. User requirement (2026-07-04): a CLI where log lines stream and scroll
> below while a GPU/usage header stays pinned at the top and keeps refreshing no matter how
> long the log gets.

## Design decisions

- **Read-only observer.** The status CLI never writes any store file, never takes `withLock`
  or `.drain.lock`, never triggers drain, never calls the LLM. A monitor that contends with
  the pipeline it observes is a bug. It reads files directly plus read-only externals
  (Ollama `GET /api/ps`, `nvidia-smi`).
- **Same resolution as the pipeline.** `dataDir` and the Ollama host come from `loadConfig()`
  — the CLI observes whatever store/host the server and hook actually use (respects
  `MEMORY_MANAGER_DATA_DIR` etc.), never a hardcoded path.
- **Sticky header via ANSI scroll region, zero dependencies.** DECSTBM (`CSI <top>;<bottom> r`)
  confines scrolling to the rows below the header; the header is redrawn in place on a timer
  with cursor save/restore. blessed/ink would add a dependency tree for two escape sequences.
- **Polling tail, not `fs.watch`.** Poll file size on an interval and read appended bytes from
  the saved offset. `fs.watch` on Windows is unreliable around the store's tmp+rename atomic
  writes. Rotation awareness: a size *decrease* (drain's `rotatePending` rewrites the live
  file) resets the offset instead of mis-reading.
- **Every header source degrades gracefully.** No `nvidia-smi` on PATH → drop the GPU line.
  Ollama unreachable → show `ollama: unreachable`. Missing/corrupt store files → zeros. The
  CLI itself never crashes because a source is absent.

## Requirements

### S1. Entry point

- `src/status.ts` → `dist/status.js`, npm script `"status": "node dist/status.js"`. No `bin`
  entry, no new dependency.
- Default mode is the live view and requires a TTY. `--once` (or a non-TTY stdout) prints a
  single plain snapshot (header content + last ~20 log lines, no escape sequences) and exits.

### S2. Sticky header (refresh ~2s)

- GPU line: utilization % and VRAM used/total from
  `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits`
  (omitted when unavailable).
- Ollama line: loaded models from `GET /api/ps` — name, `size_vram`, expiry — or `unreachable`.
- Pipeline line: pending checkpoints (`checkpoints.jsonl` lines − `checkpointOffset`),
  unconsumed events (`hook-events.jsonl` lines − `eventOffset`), memory counts by state
  (promoted / candidate), and timestamp of the newest entry across `*-errors.jsonl`.
- Header occupies a fixed number of top rows plus one separator rule; redraw never scrolls or
  bleeds into the log region. Terminal resize recomputes the scroll region.

### S3. Log body (scrolling tail)

- Merged follow of `hook-events.jsonl`, `hook-errors.jsonl`, `candidate-errors.jsonl`: on
  start, the last ~20 lines as context, then appended lines as they arrive.
- One formatted line per record: local `HH:MM:SS`, source tag (`event`/`hook-err`/`cand-err`),
  event kind, short harness/cwd, one-line payload gist. Error sources render in red. Malformed
  JSONL lines render as a raw truncated line rather than crashing the tail.
- Long output only ever scrolls the log region; the header stays pinned (user requirement).

### S4. Terminal lifecycle

- On exit (including SIGINT): reset the scroll region (`CSI r`), restore cursor visibility,
  leave the terminal usable.

### V. Verification

- offline: exported pure pieces get cases — log-line formatter (raw record → formatted line,
  malformed line fallback), backlog derivation (file contents + pipeline state → counts),
  tail offset logic (append advances, size-shrink resets). Header assembly from stubbed
  source values (including absent GPU / unreachable Ollama) is decidable offline.
- integration: no new Ollama-dependent verify case — `/api/ps` is an enrichment with an
  offline-covered degrade path.
- TDD note: the escape-sequence rendering loop itself is display-only; it is covered by the
  acceptance smoke below, not by unit tests (smallest-targeted-validation clause).

## Scope boundaries

- No web server, no historical charts, no per-project filtering, no `--interval` knob, no
  writes/locks/drain, no new dependency, no `bin` entry. Trigger for a web view: the CLI is
  in daily use and someone actually wants it on another machine/screen.
- `nvidia-smi` only — non-NVIDIA GPUs just lose the utilization line (Ollama VRAM still shows).

## Acceptance

- `npm run status` in a real terminal: header refreshes in place (~2s) while log lines from a
  live session stream and scroll beneath it; the header never scrolls away regardless of log
  volume; Ctrl-C restores a normal terminal.
- With Ollama stopped and/or `nvidia-smi` absent, the view still runs with a degraded header.
- `--once` (and non-TTY invocation) prints one clean snapshot and exits 0.
- `verify:offline` green with the new cases; `verify` green (unchanged integration surface).
