import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { createCheckpoint, detectCheckpoint, isRelayBookkeepingPayload, type MemoryCheckpoint } from "./checkpoints.js";
import {
  STORE_LOCK_TIMEOUT,
  type OperationBudget
} from "./persistence.js";
import { sanitizeEventPayload } from "./sanitize.js";
import type { StoreContext, StoreErrorRow } from "./store-context.js";
import { type MemoryCandidate } from "./types.js";

// Operations borrow only these capabilities; lock scopes stay inside their original bodies.
type Context = Pick<StoreContext, "appendLineSynced" | "appendRawEvent" | "candidateErrorPath" | "checkpointArchivePath" | "checkpointPath" | "config" | "logStoreError" | "rawEventArchivePath" | "rawEventPath" | "readJsonLines" | "readWithArchive" | "withLock">;

export async function appendRawEvent(this: Context, event: Record<string, unknown>, budget?: OperationBudget): Promise<void> {
  // A plain relay bookkeeping Stop ({task, result}) creates no checkpoint and is evidence for nothing,
  // so drop it whole. Explicit echo/session keys make it credit-bearing; the shared predicate preserves
  // those Stops even though they carry no extraction content.
  if (String(event.event ?? "") === "Stop" && isRelayBookkeepingPayload(event.payload)) return;
  await mkdir(this.config.dataDir, { recursive: true });
  // S6: ids are always freshly generated, so the old whole-file dedup read could never fire.
  const rawEvent: Record<string, unknown> = { ...event, id: typeof event.id === "string" ? event.id : `event-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}` };
  // P6: derivation (correction classification + candidate extraction) no longer runs inline. The
  // checkpoint marker is the queue; correction scanning keys off the event offset. Both drain
  // lazily on the next MCP tool call (drainPending), keeping hook latency flat.
  const reason = detectCheckpoint(String(rawEvent.event ?? ""), rawEvent.payload);
  const checkpoint = reason
    ? createCheckpoint({
      reason,
      sourceEventId: typeof rawEvent.id === "string" ? rawEvent.id : undefined,
      event: String(rawEvent.event ?? ""),
      receivedAt: typeof rawEvent.receivedAt === "string" ? rawEvent.receivedAt : undefined,
      payload: rawEvent.payload,
      harness: typeof rawEvent.harness === "string" ? rawEvent.harness : undefined,
      cwd: typeof rawEvent.cwd === "string" ? rawEvent.cwd : undefined
    })
    : undefined;
  // A7-T03: append the event and its checkpoint marker under ONE lock section (was two) so no
  // concurrent writer can interleave between the two files, at one lock cycle instead of two.
  // createCheckpoint is pure value-building, so it stays outside the lock. The two writes still target
  // different files, so a process crash between them can drop just the marker — but event-first
  // ordering means that never leaves a marker without its originating event (only the reverse, which
  // is harmless: an eventless window advances as bookkeeping-only).
  // R18-T07 (Q5): checkpoint-boundary durability — a checkpoint-carrying append fsyncs the event
  // file THEN the marker (fsync flushes every buffered plain append to that file, so a durable
  // marker implies its whole window is durable through power loss). Non-checkpoint events keep the
  // plain fast append; per-event fsync stays rejected (measured +8ms p50 per event on target
  // hardware vs ~10ms total per checkpoint). See docs/decisions/R18-T07-ADR-raw-evidence-durability.md.
  await this.withLock(async () => {
    if (checkpoint) {
      await this.appendLineSynced(this.rawEventPath, JSON.stringify(rawEvent) + "\n");
      await this.appendLineSynced(this.checkpointPath, JSON.stringify(checkpoint) + "\n");
    } else {
      await appendFile(this.rawEventPath, JSON.stringify(rawEvent) + "\n", "utf8");
    }
  }, budget?.deadlineAt);
}

export async function appendImportedEvents(this: Context,
  events: Record<string, unknown>[],
  budget?: OperationBudget
): Promise<{ stored: number; duplicates: number }> {
  if (events.length === 0) return { stored: 0, duplicates: 0 };
  const prepared = events.map((event) => {
    if (typeof event.id !== "string" || !event.id) {
      throw new Error("Imported events require a stable id");
    }
    const rawEvent = { ...event };
    const reason = detectCheckpoint(String(rawEvent.event ?? ""), rawEvent.payload);
    if (!reason) throw new Error(`Imported event is not checkpoint-bearing: ${rawEvent.id}`);
    return {
      rawEvent,
      checkpoint: createCheckpoint({
        reason,
        sourceEventId: rawEvent.id as string,
        event: String(rawEvent.event ?? ""),
        receivedAt: typeof rawEvent.receivedAt === "string" ? rawEvent.receivedAt : undefined,
        payload: rawEvent.payload,
        harness: typeof rawEvent.harness === "string" ? rawEvent.harness : undefined,
        cwd: typeof rawEvent.cwd === "string" ? rawEvent.cwd : undefined
      })
    };
  });

  await mkdir(this.config.dataDir, { recursive: true });
  return this.withLock(async () => {
    const [archivedEvents, liveEvents, archivedCheckpoints, liveCheckpoints] = await Promise.all([
      this.readJsonLines(this.rawEventArchivePath, "hook-events.jsonl"),
      this.readJsonLines(this.rawEventPath, "hook-events.jsonl"),
      this.readJsonLines(this.checkpointArchivePath, "checkpoints.jsonl"),
      this.readJsonLines(this.checkpointPath, "checkpoints.jsonl")
    ]);
    const existingEvents = new Set(
      [...archivedEvents, ...liveEvents]
        .map((event) => event.id)
        .filter((id): id is string => typeof id === "string")
    );
    const existingCheckpoints = new Set(
      [...archivedCheckpoints, ...liveCheckpoints]
        .map((checkpoint) => checkpoint.sourceEventId)
        .filter((id): id is string => typeof id === "string")
    );
    const freshEvents: Record<string, unknown>[] = [];
    const freshCheckpoints: MemoryCheckpoint[] = [];
    let stored = 0;
    for (const { rawEvent, checkpoint } of prepared) {
      const id = rawEvent.id as string;
      const hasEvent = existingEvents.has(id);
      const hasCheckpoint = existingCheckpoints.has(id);
      if (hasEvent && hasCheckpoint) continue;
      if (!hasEvent) {
        freshEvents.push(rawEvent);
        existingEvents.add(id);
      }
      if (!hasCheckpoint) {
        freshCheckpoints.push(checkpoint);
        existingCheckpoints.add(id);
      }
      stored += 1;
    }
    if (stored === 0) {
      return { stored: 0, duplicates: prepared.length };
    }
    if (freshEvents.length > 0) {
      await this.appendLineSynced(
        this.rawEventPath,
        freshEvents.map((event) => JSON.stringify(event)).join("\n") + "\n"
      );
    }
    if (freshCheckpoints.length > 0) {
      await this.appendLineSynced(
        this.checkpointPath,
        freshCheckpoints.map((checkpoint) => JSON.stringify(checkpoint)).join("\n") + "\n"
      );
    }
    return { stored, duplicates: prepared.length - stored };
  }, budget?.deadlineAt);
}

// R8-O1: observability-only recall log. One McpRecall raw event per search-serving MCP tool call,
// logged even for zero results (dead-recall rate is a target metric). The distinct event name (NOT
// MemoryInjection) keeps this structurally out of drain's echo-intersection credit path, and O2
// filters it out of LLM extraction windows. Fail-open: a log-write failure must never fail the tool
// call — it lands in candidate-errors.jsonl like other best-effort paths.
export async function logRecall(this: Context, input: {
  tool: string;
  query: string;
  returnedMemoryIds: string[];
  // A4-T04: `scores` are cosine-derived rankScores; `graphScores` are graph-path scores (different
  // scale). begin_turn mixes both corpora, so they ride separate aligned channels (null where a
  // memory isn't in that channel) instead of one incomparable array.
  scores: (number | null)[];
  graphScores?: (number | null)[];
  filters: { project?: string; harness?: string; tags?: string[]; kinds?: string[] };
  sessionId?: string;
  harness?: string;
}, budget?: OperationBudget): Promise<void> {
  try {
    const event: Record<string, unknown> = {
      event: "McpRecall",
      tool: input.tool,
      query: sanitizeEventPayload(input.query), // same size-cap + secret-masking as stored hook payloads
      returnedMemoryIds: input.returnedMemoryIds,
      scores: input.scores,
      ...(input.graphScores ? { graphScores: input.graphScores } : {}),
      filters: input.filters,
      harness: input.harness,
      cwd: process.cwd(),
      receivedAt: new Date().toISOString()
    };
    if (input.sessionId) event.sessionId = input.sessionId;
    await this.appendRawEvent(event, budget);
  } catch (error: any) {
    // T3: after a deadline lock miss the same contended .write.lock must not be re-entered for
    // diagnostics (logStoreError appends under it) — rethrow so a budgeted caller falls back to its
    // own lock-free channel (the hook's bounded hook-errors.jsonl).
    if (budget?.deadlineAt !== undefined && error?.code === STORE_LOCK_TIMEOUT) throw error;
    // logStoreError is itself best-effort (withLock does the dataDir mkdir), so observability never fails a recall.
    await this.logStoreError({ kind: "failure", recallLog: input.tool, message: error?.message ?? String(error) });
  }
}

// A2-T06 / A7-T03: best-effort append to the store's general-purpose error/audit log
// (candidate-errors.jsonl — the on-disk name is kept for compatibility despite covering recall,
// mirror, correction, echo, drain and extraction diagnostics, not just candidates). It swallows its
// OWN failure so the drain's fail-open contract ("never throws") holds even when the log itself is
// unwritable (full disk, path clobbered): every store error-logging site routes through here rather
// than a bare withLock(appendFile) whose throw would propagate to the invoking tool call. Accepts an
// array to batch a directory pass into one lock section (sweepEchoFiles) instead of one lock per row.
// R20-T01: every row carries a `kind` (skip|info|failure) assigned at THIS write time — the type
// requires it so a new call site cannot silently land in the failure-inflating "no kind" default.
// deriveBacklog's "err" count (status/memory_stats) sums failures only; skip/info are the free-advance
// and GC audit trail and are surfaced in their own buckets, never dropped.
export async function logStoreError(this: Context, entry: StoreErrorRow | StoreErrorRow[]): Promise<void> {
  const rows = Array.isArray(entry) ? entry : [entry];
  if (rows.length === 0) return;
  try {
    const now = new Date().toISOString();
    const text = rows.map((row) => JSON.stringify({ ...row, occurredAt: now }) + "\n").join("");
    await this.withLock(() => appendFile(this.candidateErrorPath, text, "utf8"));
  } catch {
    // logging must never fail the drain
  }
}

// C4: a candidate's evidence ids must resolve even after rotation moved their records to the
// .archive.jsonl sibling — search the archive and the live log together.
export async function resolveEvidence(this: Context, candidate: MemoryCandidate): Promise<{ checkpoint?: Record<string, unknown>; events: Record<string, unknown>[] }> {
  const events = await this.readWithArchive(this.rawEventPath, this.rawEventArchivePath, "hook-events.jsonl");
  const checkpoints = await this.readWithArchive(this.checkpointPath, this.checkpointArchivePath, "checkpoints.jsonl");
  const eventById = new Map(events.map((event) => [event.id, event]));
  return {
    checkpoint: checkpoints.find((checkpoint) => checkpoint.id === candidate.evidence.checkpointId),
    events: candidate.evidence.eventIds.map((id) => eventById.get(id)).filter((event): event is Record<string, unknown> => event !== undefined)
  };
}

export async function readWithArchive(this: Context, livePath: string, archivePath: string, sourceFile: string): Promise<Record<string, unknown>[]> {
  const archived = await this.readJsonLines(archivePath, sourceFile);
  const live = await this.readJsonLines(livePath, sourceFile);
  return [...archived, ...live];
}
