// T11 (design plan §6 모듈 구성): drain/pipeline pure seam + the shared read-only PipelineSnapshot.
// Only helpers already test-locked by R18-T04 moved here (drain summary types, report rendering,
// deadline-timeout classification); drain round orchestration stays in MemoryStore. The snapshot
// derivation moved from status.ts so status and memory_stats read ONE implementation — their
// backlog/error counts cannot drift (§5 관측·평가·문서 정합). store.ts/status.ts re-export these
// names so their public import paths are unchanged.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { OllamaError } from "./ollama.js";

// R10-D1: what one drainPending() run processed. `budgetExhausted` means the run stopped because it
// hit its LLM extraction budget with work still pending — process_pending loops while this is true.
// R10-D2: `coalesced` counts older same-stream markers that advanced without their own LLM extraction
// (their evidence rolled into their run's newest marker) — visible, not silent.
// A3-T03: `failures` counts poison (non-retryable) extraction/correction failures that advanced the
// offset — those markers are DONE but produced nothing, so reporting them as clean progress hides real
// data loss. `stopReason` names why the drain stopped so process_pending can tell "nothing pending"
// apart from "Ollama down" / "lock held elsewhere" / "drain error"; `lastError` carries the most recent
// failure/outage message for the user-visible report.
// T4: "deadline" = the absolute wall-clock deadline an MCP entry passed was reached. Work already
// durable at that moment keeps its progress (checkpoint advanced, unvalidated candidates deferred to
// the review queue — `deferredCandidates`); work not yet durable (a mid-generate abort) stays pending
// so the next drain retries the same evidence window.
export type DrainStopReason = "empty" | "retryable-failure" | "lock-held" | "deadline" | "error";
export type DrainSummary = { checkpoints: number; extractions: number; coalesced: number; budgetExhausted: boolean; failures: number; deferredCandidates: number; stopReason: DrainStopReason; lastError?: string };

// R16-S3: the aggregate result of draining to completion. process_pending's loop-until-budget-exhausted
// valve is no longer copy-pasted — both the MCP process_pending handler and the dist/drain.js CLI call
// drainAll. `budgetExhausted` is deliberately absent: it is a per-round loop signal, not a final summary
// field. `rounds` counts how many drainPending rounds were run.
export type DrainAllSummary = { checkpoints: number; coalesced: number; extractions: number; failures: number; deferredCandidates: number; rounds: number; stopReason: DrainStopReason; lastError?: string };

// R16-S1/S3: render the drainAll aggregate as the user-visible report. Both the MCP process_pending
// handler and the dist/drain.js CLI stdout render from this same structure so the two surfaces cannot
// drift. lastError carries the stop-reason message (retryable outage / fatal error), never a per-marker
// poison failure — see [[drain-summary-laststop-error-must-match-stopreason]].
export function formatDrainAllReport(s: DrainAllSummary): string {
  let text = `Pending derivation drained: ${s.checkpoints} checkpoint(s) advanced (${s.coalesced} coalesced), ${s.extractions} extraction(s) across ${s.rounds} round(s).`;
  if (s.failures > 0) text += ` ${s.failures} extraction(s) FAILED — see candidate-errors.jsonl.`;
  if (s.deferredCandidates > 0) text += ` ${s.deferredCandidates} candidate(s) deferred unvalidated to the review queue (deadline).`;
  if (s.stopReason === "retryable-failure") text += ` Stopped: Ollama unreachable (retryable) — will retry next drain${s.lastError ? ` (${s.lastError})` : ""}.`;
  else if (s.stopReason === "lock-held") text += ` Stopped: drain lock held by another process.`;
  else if (s.stopReason === "deadline") text += ` Stopped: drain deadline reached — remaining work continues next drain${s.lastError ? ` (${s.lastError})` : ""}.`;
  else if (s.stopReason === "error") text += ` Stopped: drain error${s.lastError ? ` (${s.lastError})` : ""}.`;
  return text;
}

// T4: true when an Ollama timeout abort was caused by the drain's absolute deadline (the clamped
// per-request timeout fired AND the deadline has passed) — that work is retried next drain. A timeout
// with the deadline still ahead is the chronic-slow-model case and stays poison (advance), or the
// per-candidate skip, exactly as before.
export function isDeadlineTimeout(error: unknown, deadlineAt?: number): boolean {
  return deadlineAt !== undefined && Date.now() >= deadlineAt &&
    error instanceof OllamaError && error.cause instanceof Error && error.cause.name === "TimeoutError";
}

// ── shared pipeline snapshot (status CLI + memory_stats) ─────────────────────────────────────────

// T11: the shared read-only operational snapshot (design plan §6 주요 인터페이스). status.ts's
// PipelineInfo is an alias of this type; store.stats() embeds the same shape under `pipeline`.
export type PipelineSnapshot = {
  pendingCheckpoints: number;
  unconsumedEvents: number;
  promoted: number;
  candidate: number;
  newestError: string | null;
  // R20-T01: per-error-file counts split by the record's severity `kind` (stamped at write time by
  // logStoreError). `errorCounts` counts FAILURES ONLY (invalid JSON, timeout, unreachable, mirror,
  // echo-credit, correction) — that is the number the status/memory_stats "err" line reports, so a
  // pile of bookkeeping skips (Stop-only windows) or info notices (echo-orphan, candidate-cap) no
  // longer inflates it into a false health alarm. The skip/info records are NOT dropped (they are the
  // free-advance/GC audit trail — user-visible error reporting must not weaken); they are surfaced in
  // their own buckets so status can show "err N (skip M, info K)". `legacyCounts` holds kind-less rows
  // in a kind-aware file (candidate-errors) — they age out naturally as the cap rotates the log.
  // hook-errors.jsonl carries no kind and is all-failure by contract, so its rows count as failures.
  errorCounts: { tag: string; count: number }[];
  skippedCounts: { tag: string; count: number }[];
  infoCounts: { tag: string; count: number }[];
  legacyCounts: { tag: string; count: number }[];
};

// Count parsed JSONL records — lines that JSON.parse cleanly. Store offsets count parsed records, so
// counting raw lines here would let a corrupt line inflate the pending backlog above what drain sees.
function countRecords(text: string): number {
  let n = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      JSON.parse(raw);
      n++;
    } catch {
      // Skip a corrupt line — it is not a record the drain offset will ever count.
    }
  }
  return n;
}

// Short source tag for an error file: "candidate-errors.jsonl" → "candidate", "hook-errors.jsonl" → "hook".
function errorTag(file: string): string {
  return file.replace(/-errors\.jsonl$/i, "") || file;
}

// Derive the pipeline backlog line from raw file contents + persisted offsets. Counts clamp to zero
// (an offset can momentarily lead the line count mid-rotation) and corrupt memory lines are skipped.
export function deriveBacklog(input: {
  checkpointsText: string;
  eventsText: string;
  memoriesText: string;
  errors: { file: string; text: string }[];
  state: { checkpointOffset: number; eventOffset: number };
}): PipelineSnapshot {
  let promoted = 0;
  let candidate = 0;
  for (const raw of input.memoriesText.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const state = (JSON.parse(raw) as { state?: string }).state;
      if (state === "promoted") promoted++;
      else if (state === "candidate") candidate++;
    } catch {
      // Skip a corrupt memory line rather than crash — the store quarantines it elsewhere.
    }
  }

  let newestError: string | null = null;
  const errorCounts: { tag: string; count: number }[] = [];
  const skippedCounts: { tag: string; count: number }[] = [];
  const infoCounts: { tag: string; count: number }[] = [];
  const legacyCounts: { tag: string; count: number }[] = [];
  for (const { file, text } of input.errors) {
    // hook-errors.jsonl is all-failure by contract (no kind field), so a kind-less row there is a
    // failure, not a legacy candidate-error awaiting reclassification.
    const kindAware = !/^hook-errors\.jsonl$/i.test(file);
    let failure = 0, skip = 0, info = 0, legacy = 0;
    for (const raw of text.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      try {
        const rec = JSON.parse(raw) as Record<string, unknown>;
        const kind = rec.kind;
        if (kind === "skip") skip++;
        else if (kind === "info") info++;
        else if (kind === "failure") failure++;
        else if (kindAware) legacy++; // kind-less row in a kind-aware file → legacy bucket (cap-rotated away)
        else failure++; // hook-errors etc.: kind-less is failure
        const ts = typeof rec.receivedAt === "string" ? rec.receivedAt : typeof rec.occurredAt === "string" ? rec.occurredAt : undefined;
        if (ts && (newestError === null || ts > newestError)) newestError = ts;
      } catch {
        // Skip a corrupt error line.
      }
    }
    const tag = errorTag(file);
    if (failure > 0) errorCounts.push({ tag, count: failure });
    if (skip > 0) skippedCounts.push({ tag, count: skip });
    if (info > 0) infoCounts.push({ tag, count: info });
    if (legacy > 0) legacyCounts.push({ tag, count: legacy });
  }

  return {
    pendingCheckpoints: Math.max(0, countRecords(input.checkpointsText) - (input.state.checkpointOffset || 0)),
    unconsumedEvents: Math.max(0, countRecords(input.eventsText) - (input.state.eventOffset || 0)),
    promoted,
    candidate,
    newestError,
    errorCounts,
    skippedCounts,
    infoCounts,
    legacyCounts
  };
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return ""; // missing/unreadable store file → treated as empty (degrade-graceful).
  }
}

// Collect the snapshot from a dataDir. Read-only and lock-free (same contract as the status CLI:
// never writes a store file, never takes withLock/.drain.lock, degrades to zeros on any read error).
// Both status.ts's header and MemoryStore.stats() call this, so the two surfaces read one source.
export async function collectPipelineSnapshot(dataDir: string): Promise<PipelineSnapshot> {
  const errorFiles = await readdir(dataDir).then((files) => files.filter((f) => f.endsWith("-errors.jsonl"))).catch(() => [] as string[]);
  const [checkpointsText, eventsText, memoriesText, stateText, errors] = await Promise.all([
    readText(join(dataDir, "checkpoints.jsonl")),
    readText(join(dataDir, "hook-events.jsonl")),
    readText(join(dataDir, "memories.jsonl")),
    readText(join(dataDir, "pipeline-state.json")),
    Promise.all(errorFiles.map(async (file) => ({ file, text: await readText(join(dataDir, file)) })))
  ]);
  let state = { checkpointOffset: 0, eventOffset: 0 };
  try {
    const parsed = JSON.parse(stateText) as { checkpointOffset?: number; eventOffset?: number };
    state = { checkpointOffset: Number(parsed.checkpointOffset) || 0, eventOffset: Number(parsed.eventOffset) || 0 };
  } catch {
    // No/corrupt state file → zero offsets (everything pending).
  }
  return deriveBacklog({ checkpointsText, eventsText, memoriesText, errors, state });
}
