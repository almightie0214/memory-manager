import { appendFile } from "node:fs/promises";
import { type MemoryCheckpoint } from "./checkpoints.js";
import { isCorrectionHintEvent } from "./extraction.js";
import {
  serializeLines
} from "./persistence.js";
import { type DrainAllSummary, type DrainStopReason, type DrainSummary } from "./pipeline.js";
import type { StoreContext } from "./store-context.js";
import {
  clampOffsets,
  planCandidateCompaction,
  planCheckpointRun,
  planDrainProgress,
  planRotation,
  planTerminalEmbeddingCompaction,
  retainedRawLines,
  retainedTail,
} from "./store-drain.js";

// Operations borrow only these capabilities; lock scopes stay inside their original bodies.
type Context = Pick<StoreContext, "acquireDrainLock" | "atomicWrite" | "candidateArchivePath" | "candidateErrorPath" | "candidatePath" | "checkpointArchivePath" | "checkpointPath" | "compactStore" | "config" | "creditWindowEcho" | "drainPending" | "extractFromCheckpoint" | "list" | "logStoreError" | "pipelineStatePath" | "pruneArchives" | "rawEventArchivePath" | "rawEventPath" | "readJsonLines" | "readPipelineState" | "readText" | "rotatePending" | "scanCorrection" | "sweepEchoFiles" | "usageLabelPath" | "withLock" | "writeMemories" | "writePipelineState">;

const ARCHIVE_RETENTION_MULTIPLE = 10;

// R16-S3: drain the pending pipeline to completion — the "drain it all" valve. Repeats drainPending
// rounds while the budget keeps stopping short of the end (process_pending's loop-until-empty valve,
// now shared with the dist/drain.js CLI — no duplicated loop logic). A round that stops for any other
// reason (nothing pending / retryable Ollama outage / lock-held) ends the loop. This is a thin wrapper:
// no new offset/lock/rotation logic — drainPending already guarantees idempotent advance, crash-safe
// offset, and the cross-process drain lock; waitForLock absorbs lock contention exactly as process_pending
// did. The loop keys on budgetExhausted (not "pending remains") so a retryable Ollama outage stops
// instead of spinning against a dead daemon — see [[process-pending-loop-must-key-on-budget-not-pending]].
export async function drainAll(this: Context, opts?: { waitForLock?: boolean; deadlineAt?: number }): Promise<DrainAllSummary> {
  let checkpoints = 0;
  let extractions = 0;
  let coalesced = 0;
  let failures = 0;
  let deferredCandidates = 0;
  let rounds = 0;
  let stopReason: DrainStopReason = "empty";
  let lastError: string | undefined;
  for (;;) {
    const summary = await this.drainPending(opts);
    checkpoints += summary.checkpoints;
    extractions += summary.extractions;
    coalesced += summary.coalesced;
    failures += summary.failures;
    deferredCandidates += summary.deferredCandidates;
    rounds++;
    // A3-T03: the last round's stop reason is why the loop is ending — carry it (and the last error) so
    // the report distinguishes "nothing pending" from "Ollama down" / "lock held" / "error".
    stopReason = summary.stopReason;
    if (summary.lastError) lastError = summary.lastError;
    if (!summary.budgetExhausted) break;
    // T4: a budget-exhausted round that also consumed the deadline must not start another round —
    // the CLI passes no deadlineAt and keeps looping until empty (full drain).
    if (opts?.deadlineAt !== undefined && Date.now() >= opts.deadlineAt) { stopReason = "deadline"; break; }
  }
  return { checkpoints, coalesced, extractions, failures, deferredCandidates, rounds, stopReason, lastError };
}

export async function runDrain(this: Context, waitForLock: boolean, deadlineAt?: number): Promise<DrainSummary> {
  // R10-D3: one drainer at a time ACROSS PROCESSES. In-process concurrency is already coalesced by
  // this.draining, but several MCP servers (parallel waves + interactive sessions) sharing this dataDir
  // can all start grinding the same backlog, serializing behind one Ollama and stacking timeouts. A
  // dedicated non-blocking drain lock makes every other process SKIP instantly — the holder is doing the
  // work, so the losing tool call proceeds at zero derivation cost. A skip is a no-op summary (nothing
  // advanced, budgetExhausted=false so process_pending's loop stops rather than spinning).
  // A2-T06: acquiring the lock must itself honor "never throws" — mkdir/writeFile failures are logged
  // best-effort and reported as a no-op drain, not propagated to the invoking tool call.
  let lock: { release: () => Promise<void>; refresh: () => Promise<void> } | null;
  try {
    lock = await this.acquireDrainLock(waitForLock);
  } catch (error: any) {
    const message = error?.message ?? String(error);
    await this.logStoreError({ kind: "failure", type: "drain", phase: "acquire", message });
    return { checkpoints: 0, extractions: 0, coalesced: 0, budgetExhausted: false, failures: 0, deferredCandidates: 0, stopReason: "error", lastError: message };
  }
  // A skip (another process holds the drain lock) is not an error — report it as its own stop reason so
  // process_pending can say so instead of implying the pipeline is empty.
  if (!lock) return { checkpoints: 0, extractions: 0, coalesced: 0, budgetExhausted: false, failures: 0, deferredCandidates: 0, stopReason: "lock-held" };
  // R10-D1: one drain buys at most `budget` LLM extraction/correction calls; the remainder waits for
  // the next drain. This caps the invoking tool call's derivation latency at budget × generate
  // timeout so a checkpoint backlog can't hold start_task hostage. Advances that cost no LLM (empty
  // windows, echo-credit-only markers, no-hint prompts) don't consume budget. `remaining` is shared
  // across phases (a) and (b) — both make generate calls, so both draw the same latency ceiling.
  const budget = Math.max(1, Math.floor(this.config.drainBudget ?? 3));
  let remaining = budget;
  // A3-T03: poison (non-retryable) failures advance the offset but produce nothing — count them so
  // process_pending reports real data loss instead of clean progress (per-marker detail goes to
  // candidate-errors.jsonl). stopReason starts "empty" (drained to the end / nothing pending) and is
  // upgraded to "retryable-failure" on a retryable break; lastError carries the message of whatever
  // STOPPED the drain (the retryable outage or a fatal error), not a per-marker poison, so the rendered
  // stop reason and its message always match.
  let failures = 0;
  // T4: candidates a deadline left persisted-but-unvalidated (they stay in the review queue; the
  // checkpoint advanced, so no re-extraction will pick them up — manual review is their exit).
  let deferredCandidates = 0;
  let stopReason: DrainStopReason = "empty";
  let lastError: string | undefined;
  try {
    const state = await this.readPipelineState();
    // Offsets are absolute line counts over the live file; C4 rotation (below) decrements them by the
    // number of rotated lines so a shrunk live file and its offsets stay in sync. A2-T06: a raced
    // double-drainer/rotation can persist an offset PAST the current file length; clamp both to length
    // below so an overshoot is corrected (and re-persisted) instead of silently skipping every future
    // marker. `state.reset` is true when pipeline-state.json was corrupt — the "gates absorb re-derivation"
    // rationale holds for EXTRACTION only, so the non-idempotent credit/correction side effects are
    // skipped this drain (see readPipelineState).

    // (a) unextracted checkpoint markers. Advance past a marker on success or a poison (non-retryable)
    // failure, but stop at a retryable failure (Ollama unreachable) so it is retried next drain —
    // otherwise a drain that ran before Ollama was up would drop that window's candidates for good.
    const checkpoints = (await this.readJsonLines(this.checkpointPath, "checkpoints.jsonl")) as unknown as MemoryCheckpoint[];
    const startCheckpointOffset = clampOffsets(
      state,
      checkpoints.length,
      Number.MAX_SAFE_INTEGER
    ).checkpointOffset;
    let cpOffset = startCheckpointOffset;
    let coalesced = 0;
    // R10-D2: Claude fires Stop per turn, so consecutive pending checkpoints of one (harness, cwd)
    // stream describe one continuous evidence span. Extracting each slice separately multiplies LLM
    // calls without adding information, so coalesce a same-stream run into a single extraction on its
    // NEWEST marker (window spans the merged run: the boundary before the run → the newest); the older
    // markers advance with no LLM call. Strong-echo credit is the opposite — per-checkpoint (each Stop
    // may carry its own recallPointer/usedMemoryIds/sessionOutcome) and costs no LLM — so it still runs
    // for every hook_stop in the run. Extract the newest FIRST, then advance+credit the whole run only
    // on a non-retry outcome: this keeps the invariant that a retryable Ollama outage credits nobody and
    // leaves the whole run pending (offset unmoved), so the next drain re-attempts the same merged span
    // (never a shrunk one). See [[drain-offset-retryable-vs-poison]] / [[drain-credit-side-effects-...]].
    while (cpOffset < checkpoints.length && remaining > 0) {
      // T4: deadline check before committing to another (potentially generate-bearing) marker. A
      // pre-work stop leaves the marker pending — same retry semantics as a mid-generate abort.
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) { stopReason = "deadline"; break; }
      const run = planCheckpointRun(checkpoints, cpOffset);
      const outcome = await this.extractFromCheckpoint(
        checkpoints[run.runEnd]!,
        run.previousBoundary,
        deadlineAt
      );
      // T4: a deadline that aborted the generate itself (`deadline` + `retry`) persisted nothing —
      // the run stays pending exactly like a retryable outage, but reports its own stop reason.
      if (outcome.retry) { stopReason = outcome.deadline ? "deadline" : "retryable-failure"; lastError = outcome.failed; break; } // whole run stays pending; nobody credited (retryable never credits)
      if (outcome.failed) failures++; // poison: the run advanced but produced nothing (detail in candidate-errors.jsonl); lastError tracks the stop reason, not per-marker poison
      // The run advances together (success or poison — never a retryable break, which took the branch
      // above). H3 + R7-E2: advancing past each marker is the moment to close its window and consume both
      // echo channels (at-most-once modulo the crash-window ceiling on creditWindowEcho). Only hook_stop
      // carries the { usedMemoryIds, sessionOutcome } contract; PreCompact/finish markers advance silent.
      // A2-T06: on a corrupt-state reset the whole backlog re-runs from 0; echo credit is a
      // non-idempotent counter bump (markSuccessfulUse), so skip it on reset — only the (gate-absorbed)
      // re-extraction above is safe to repeat.
      if (!state.reset) {
        for (let i = cpOffset;i <= run.runEnd;i++) {
          const c = checkpoints[i]!;
          if (c.reason === "hook_stop") await this.creditWindowEcho(c, checkpoints, i);
        }
      }
      coalesced += run.coalesced; // the older markers that advanced without their own extraction
      if (outcome.extracted) {
        remaining--; // only the newest's LLM call spends budget; free advances don't
        await lock.refresh(); // A2-T06: mark progress after the slow generate so a live drainer isn't judged stale
      }
      cpOffset = planDrainProgress(
        { checkpointOffset: cpOffset, eventOffset: state.eventOffset },
        {
          checkpointOffset: run.runEnd + 1,
          eventOffset: state.eventOffset,
        }
      ).checkpointOffset;
      // T4: a deadline hit AFTER the candidates were durable advances the run (above) — the
      // unvalidated remainder stays in the review queue — and stops the drain here.
      if (outcome.deadline) { deferredCandidates += outcome.deferred ?? 0; stopReason = "deadline"; break; }
    }
    // Persist (a)'s progress before running (b), so each phase is durable independently of the other.
    if (cpOffset !== state.checkpointOffset) await this.writePipelineState({ checkpointOffset: cpOffset, eventOffset: state.eventOffset });

    // (b) unscanned UserPromptSubmit correction hints (same at-most-once / retry gating). Shares the
    // remaining budget so a correction backlog can't reintroduce the unbounded latency phase (a) fixed.
    const events = await this.readJsonLines(this.rawEventPath, "hook-events.jsonl");
    let evOffset = clampOffsets(
      state,
      Number.MAX_SAFE_INTEGER,
      events.length
    ).eventOffset;
    if (state.reset) {
      // A2-T06: correction re-annotation is non-idempotent, and (unlike extraction) costs no LLM call — so
      // on a corrupt-state reset advance the scan offset PAST the whole already-scanned backlog in one step,
      // independent of `remaining`. Doing it inside the budget-gated loop would leave evOffset stuck at 0
      // whenever phase (a) exhausted the budget, and the next (non-reset) drain would then re-apply every
      // correction — the exact re-application this reset flag exists to prevent.
      evOffset = events.length;
    } else {
      for (;evOffset < events.length;evOffset++) {
        // T4: same pre-work deadline stop as phase (a) — the unscanned event stays pending.
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) { stopReason = "deadline"; break; }
        // R19-T02: only a correction-hint event commits a chargeable generate, so only IT needs
        // budget. Requiring remaining > 0 for free (non-hint) advances too let a standing checkpoint
        // backlog in phase (a) starve this cursor at head-of-line — eventOffset froze while events
        // kept arriving (docs/reports/2026-07-11-r19-health.md §2.4). Stop AT the first hint event
        // when the budget is dry: it stays pending (evOffset < length), so budgetExhausted stays
        // true and drainAll opens the next round.
        if (remaining <= 0 && isCorrectionHintEvent(events[evOffset])) break;
        const outcome = await this.scanCorrection(events, evOffset, deadlineAt);
        if (outcome.retry) { stopReason = outcome.deadline ? "deadline" : "retryable-failure"; lastError = outcome.failed; break; }
        if (outcome.failed) failures++; // poison correction scan: counted, but lastError tracks the stop reason
        if (outcome.extracted) {
          remaining--;
          await lock.refresh();
        }
      }
    }
    if (evOffset !== state.eventOffset) await this.writePipelineState({ checkpointOffset: cpOffset, eventOffset: evOffset });

    // (c) C4 retention: rotate the oldest already-processed records past the cap into a
    // .archive.jsonl sibling, decrementing offsets by the rotated count. Evidence stays resolvable
    // because resolveEvidence() searches the archive too.
    await this.rotatePending(cpOffset, evOffset);
    await this.pruneArchives();
    await this.compactStore();

    // (d) R7-E2 orphan sweep: drop context/echo files older than the TTL so neither directory
    // accumulates (credited/vetoed files are already deleted inline at window close).
    await this.sweepEchoFiles();

    // budgetExhausted: the run stopped because the budget ran out with work still pending, so
    // process_pending should loop again. A retryable break (Ollama down) leaves `remaining > 0`, so it
    // reports false and the loop stops instead of spinning against a dead Ollama.
    // T4: a deadline stop must not report budgetExhausted even if the budget also ran dry — drainAll
    // keys its next round on budgetExhausted, and a deadline round must end the loop.
    const budgetExhausted = stopReason !== "deadline" && remaining === 0 && (cpOffset < checkpoints.length || evOffset < events.length);
    return { checkpoints: cpOffset - startCheckpointOffset, extractions: budget - remaining, coalesced, budgetExhausted, failures, deferredCandidates, stopReason, lastError };
  } catch (error: any) {
    const message = error?.message ?? String(error);
    await this.logStoreError({ kind: "failure", type: "drain", message });
    // A whole-drain lock/IO error is a hard stop; keep any poison count already gathered but report the
    // fatal error as the stop reason and last message.
    return { checkpoints: 0, extractions: budget - remaining, coalesced: 0, budgetExhausted: false, failures, deferredCandidates, stopReason: "error", lastError: message };
  } finally {
    await lock.release();
  }
}

export async function readPipelineState(this: Context): Promise<{ checkpointOffset: number; eventOffset: number; reset: boolean }> {
  const text = await this.readText(this.pipelineStatePath);
  if (!text) return { checkpointOffset: 0, eventOffset: 0, reset: false };
  try {
    const parsed = JSON.parse(text);
    return { checkpointOffset: Number(parsed.checkpointOffset) || 0, eventOffset: Number(parsed.eventOffset) || 0, reset: false };
  } catch {
    // A2-T06: corrupt state → restart from 0. Re-deriving already-seen markers is absorbed by the
    // conflict/validation gates (extraction is idempotent modulo gates), but the credit and correction
    // side effects are NOT — a blind reset would re-credit usefulness and re-apply corrections for the
    // whole backlog. So flag the reset; runDrain re-extracts (gate-absorbed) but skips those side
    // effects this drain. The accepted ceiling: a marker still unprocessed at corruption time loses its
    // one-time credit/correction — rare (corruption is a torn-write/power-loss event) and advisory, in
    // line with [[drain-credit-side-effects-inherit-crash-window]]. (A lost — not corrupt — state file
    // is indistinguishable from a first run, so it cannot be bounded here; fsync on pipeline-state
    // makes that case rare.)
    return { checkpointOffset: 0, eventOffset: 0, reset: true };
  }
}

export async function writePipelineState(this: Context, state: { checkpointOffset: number; eventOffset: number }): Promise<void> {
  await this.withLock(() => this.atomicWrite(this.pipelineStatePath, JSON.stringify(state)));
}

// C4: cap the live event/checkpoint logs. Everything runs under one lock (reads are lock-free per
// S3, so readJsonLines here won't deadlock) so appendRawEvent can't slip a line in between the
// read and the rewrite and get truncated away. Only records the offset has already passed are
// rotated (cut clamped to the offset), so no unprocessed marker is ever archived out of drain's
// reach. Crash order is archive → persist offsets → shrink live: a crash before shrinking leaves a
// full live file with a smaller offset, so the next drain re-derives already-seen records (the
// at-most-once gates absorb it) instead of skipping unprocessed ones.
export async function rotatePending(this: Context, checkpointOffset: number, eventOffset: number): Promise<void> {
  const cap = Math.max(1, Math.floor(this.config.eventLogCap ?? 5000));
  await this.withLock(async () => {
    const events = await this.readJsonLines(this.rawEventPath, "hook-events.jsonl");
    const checkpoints = await this.readJsonLines(this.checkpointPath, "checkpoints.jsonl");
    const rotation = planRotation({
      checkpointOffset,
      eventOffset,
      checkpoints,
      events,
      cap,
    });
    const { checkpointCut: cpCut, eventCut: evCut } = rotation;
    if (evCut === 0 && cpCut === 0) return;
    // 1. archive the oldest records first — a crash here re-appends harmless duplicates on the next
    //    drain, but never loses evidence (favor at-least-once archival over data loss).
    if (evCut > 0) await appendFile(this.rawEventArchivePath, serializeLines(events.slice(0, evCut)), "utf8");
    if (cpCut > 0) await appendFile(this.checkpointArchivePath, serializeLines(checkpoints.slice(0, cpCut)), "utf8");
    // 2. persist the decremented offsets before the live files shrink.
    await this.atomicWrite(this.pipelineStatePath, JSON.stringify(rotation.nextState));
    // 3. shrink the live files to the kept tail.
    if (evCut > 0) await this.atomicWrite(this.rawEventPath, serializeLines(events.slice(evCut)));
    if (cpCut > 0) await this.atomicWrite(this.checkpointPath, serializeLines(checkpoints.slice(cpCut)));
  });
}

// A4-T02: bound the .archive.jsonl siblings. rotatePending only ever appends to them, so without a
// prune they grow without limit — the unbounded read cost creditWindowEcho's live-first path now avoids,
// but resolveEvidence and the extraction/echo archive-fallback still pay per read. Keep the newest
// ARCHIVE_RETENTION_MULTIPLE × eventLogCap records of each (a window generously wider than any single
// rotation batch): echo/candidate evidence is temporally recent, so a size-bounded retention window
// preserves everything a live-first + archive-fallback read can still need for a pending window (its
// events are recent), and ancient rotated records — whose candidates are long gone — fall off.
// Best-effort under the shared lock; a missing archive parses empty and is left alone.
export async function pruneArchives(this: Context): Promise<void> {
  const cap = Math.max(1, Math.floor(this.config.eventLogCap ?? 5000)) * ARCHIVE_RETENTION_MULTIPLE;
  await this.withLock(async () => {
    for (const [path, source] of [
      [this.rawEventArchivePath, "hook-events.jsonl"],
      [this.checkpointArchivePath, "checkpoints.jsonl"],
      [this.candidateArchivePath, "candidates.jsonl"] // A4-T03: keep the terminal-candidate archive bounded too
    ] as const) {
      const records = await this.readJsonLines(path, source);
      const retained = retainedTail(records, cap);
      if (retained.changed) await this.atomicWrite(path, serializeLines(retained.records));
    }
  });
}

// A4-T03: bound the three live stores C4 rotation (events/checkpoints) never touched — memories.jsonl,
// candidates.jsonl, candidate-errors.jsonl — so months of dogfooding don't grow them without limit. Runs
// in drain phase (c) beside rotatePending/pruneArchives on the same locked atomicWrite machinery. Every
// step rewrites only when it actually removes something, so a steady-state drain (nothing to compact)
// stays read-only and never churns the promoted sidecar's mtime.
export async function compactStore(this: Context): Promise<void> {
  const cap = Math.max(1, Math.floor(this.config.eventLogCap ?? 5000));
  await this.withLock(async () => {
    // (a) memories.jsonl: strip the ~9KB embedding from terminal (deprecated/superseded) rows. Recall
    // never returns them — search reads the promoted sidecar and the correction scan filters
    // downwardStates — and both states are transition-terminal (no path back to promoted), so the
    // embedding is permanently dead weight. Keep the row's metadata; list()/stats()/graph still need it.
    const memories = await this.list();
    const compacted = planTerminalEmbeddingCompaction(memories);
    if (compacted.changed) await this.writeMemories(compacted.memories);

    // (b) candidates.jsonl: listCandidates/acceptCandidate re-parse and re-write the whole file, so its
    // monotonic growth taxes every candidate op. Archive terminal candidates — backed by a memory
    // (memoryId set) or in a downward state, both of which acceptCandidate already refuses — once they
    // fall outside the newest `cap`. Pending candidates always stay live so accept_candidate can still
    // rescue them, however old. Crash order archive→shrink: a crash between re-appends harmless
    // duplicates (pruneArchives dedups nothing, but resolveEvidence/listCandidates never read this
    // archive), never loses a candidate.
    const candidates = await this.readJsonLines(this.candidatePath, "candidates.jsonl");
    const candidateCompaction = planCandidateCompaction(candidates, cap);
    if (candidateCompaction.archived.length > 0) {
      await appendFile(this.candidateArchivePath, serializeLines(candidateCompaction.archived), "utf8");
      await this.atomicWrite(this.candidatePath, serializeLines(candidateCompaction.live));
    }

    // (c) candidate-errors.jsonl: an append-only diagnostic log with no consumer, so a newest-`cap` line
    // cap bounds it. Cap raw lines (not JSON round-tripped) so a malformed error line is never quarantined
    // out of the very log it belongs in.
    const errorText = await this.readText(this.candidateErrorPath);
    if (errorText) {
      const retained = retainedRawLines(errorText, cap);
      if (retained !== undefined) await this.atomicWrite(this.candidateErrorPath, retained);
    }

    // (d) usage-labels.jsonl (T8): append-only durable classification records — same newest-`cap`
    // raw-line bound as (c). An old record falling off is bounded retention (the exporter's replay
    // window is recent), not corruption; the id/nonce dedup lives in the exporter.
    const labelText = await this.readText(this.usageLabelPath);
    if (labelText) {
      const retained = retainedRawLines(labelText, cap);
      if (retained !== undefined) await this.atomicWrite(this.usageLabelPath, retained);
    }
  });
}
