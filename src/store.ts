import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config.js";
import { embedText, generateJson, OllamaError, setLlmDataDir } from "./ollama.js";
import { cosineSimilarity } from "./math.js";
import { memorySearchText, normalizeTags, slugify } from "./text.js";
import { type AgentMemory, type FailureInput, type FailureMemory, type GraphExpansion, type MemoryCandidate, type MemoryInput, type MemoryKind, type MemoryRecordState, type SearchResult, type TaskSession } from "./types.js";
import { graphExportPath, repoMemoryNotePath, rewriteMirrorNotes, writeGraphifyExport, writeObsidianNote, writeRepoMemoryNote } from "./integrations.js";
import { sanitizeEventPayload } from "./sanitize.js";
import { expandFromGraph } from "./graph.js";
import { createCheckpoint, detectCheckpoint, isRelayBookkeepingPayload, parseEchoIds, userAuthoredText, type MemoryCheckpoint } from "./checkpoints.js";
import { knowledgeIndexPath, projectKey, readKnowledgeIndex, resolveProjectRoot, type KnowledgeIndex } from "./knowledge.js";
import type { UsageLabelRecord } from "./label-export.js"; // type-only: erased at runtime, no module cycle
// A7-T04: pure extraction/correction/ranking helpers live in extraction.ts (this-independent, no store
// module-graph deps) so verify:offline can import them lean. MemoryStore consumes them from here.
import { boostFactor, canValidateCandidate, CANDIDATE_CAP, candidatePrompt, correctionContext, correctionPrompt, downwardStates, isBookkeepingOnlyWindow, isCorrectionHintEvent, markContradictedMemories, normalizeCandidates, normalizeCorrectionDecision, promptBudget, relatedMemoryIndexes, RESPONSE_RESERVE, trimEventWindow, windowProject, windowProjectCwd } from "./extraction.js";
// T11: drain summary types/rendering and the lock/row persistence contract live in their pure seam
// modules (design plan §6). MemoryStore consumes them from here; the re-exports keep every existing
// public import path (index.ts, drain.ts, hook.ts, tests) stable.
import { collectPipelineSnapshot, isDeadlineTimeout, type DrainAllSummary, type DrainStopReason, type DrainSummary } from "./pipeline.js";
import {
  allowedTransitions,
  countBy,
  dedupeById,
  normalizeStoredCandidate,
  normalizeStoredMemory,
  normalizeStoredSession,
  serializeLines,
  STORE_LOCK_TIMEOUT,
  type OperationBudget,
} from "./persistence.js";
import {
  buildUsageLabel,
  classifyKnowledgeEcho,
  collectInjectionEvidence,
  planEchoCredit,
  planRecallRegistration,
  resolveInjectionSet,
  selectActiveSession,
  type InjectionWindow,
} from "./store-attribution.js";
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
export { formatDrainAllReport, type DrainAllSummary, type DrainStopReason, type DrainSummary } from "./pipeline.js";
export { STORE_LOCK_TIMEOUT, type OperationBudget } from "./persistence.js";
// index.ts and status.ts import projectFromCwd from store.js — re-export keeps that path stable.
export { projectFromCwd } from "./extraction.js";

// A4-T08: the effective embedding identity is (model, text shape). embeddingVersion stamps BOTH so a
// change to either invalidates old vectors for the exclusion gates (search filter, conflict/dedup).
// Bump EMBED_TEXT_SHAPE whenever memorySearchText's field layout changes: old-shape rows then fall out
// of ranking rather than skewing cosines against fresh rows. Re-embedding legacy rows is a non-goal —
// they simply drop out (surfaced by embeddingMismatch); a model/shape swap is a swap, not a migration.
const EMBED_TEXT_SHAPE = "text-v2";
export function embeddingVersionFor(embedModel: string): string {
  return `${embedModel}#${EMBED_TEXT_SHAPE}`;
}

// R20-T01: severity of a store error/audit row, assigned at write time. `failure` is a real fault the
// "err" health count sums (invalid JSON, timeout, unreachable, mirror, echo-credit, correction, drain,
// recall-log write). `skip` is a deliberate non-extraction (bookkeeping-only / scoping-empty). `info` is
// a non-fault notice (candidate-cap, deadline-deferred, echo-orphan, echo-veto). skip/info are the
// free-advance and GC audit trail — recorded, not dropped, and tallied outside the failure count.
export type StoreErrorKind = "skip" | "info" | "failure";
type StoreErrorRow = { kind: StoreErrorKind } & Record<string, unknown>;

export class MemoryStore {
  private readonly memoryPath: string;
  private readonly promotedPath: string;
  private readonly promotedGenerationPath: string;
  private readonly sessionPath: string;
  private readonly rawEventPath: string;
  private readonly rawEventArchivePath: string;
  private readonly checkpointPath: string;
  private readonly checkpointArchivePath: string;
  private readonly candidatePath: string;
  private readonly candidateArchivePath: string;
  private readonly candidateErrorPath: string;
  private readonly usageLabelPath: string;
  private readonly pipelineStatePath: string;
  private readonly corruptPath: string;
  private readonly lockPath: string;
  private readonly drainLockPath: string;
  // P6: coalesce concurrent drains inside one process so two racing tool calls cannot double-extract
  // the same pending checkpoints (cross-process races are bounded by the atomic pipeline-state write).
  private draining?: Promise<DrainSummary>;

  constructor(private readonly config: AppConfig) {
    // Announce this store's data dir to the LLM module: per-call settings reads and usage-row
    // appends must target THIS store's dir, not the env-derived default (test isolation).
    setLlmDataDir(config.dataDir);
    this.memoryPath = join(config.dataDir, "memories.jsonl");
    // A4-T01: promoted-only sidecar so the per-prompt recall hot path reads O(promoted) rows instead of
    // parsing the whole embedding-laden store. Pure perf cache — rebuilt atomically after every
    // memories.jsonl write and only trusted when provably fresher than it (listPromoted).
    this.promotedPath = join(config.dataDir, "memories.promoted.jsonl");
    this.promotedGenerationPath = join(config.dataDir, "memories.promoted.generation.json");
    this.sessionPath = join(config.dataDir, "sessions.jsonl");
    this.rawEventPath = join(config.dataDir, "hook-events.jsonl");
    this.rawEventArchivePath = join(config.dataDir, "hook-events.archive.jsonl");
    this.checkpointPath = join(config.dataDir, "checkpoints.jsonl");
    this.checkpointArchivePath = join(config.dataDir, "checkpoints.archive.jsonl");
    this.candidatePath = join(config.dataDir, "candidates.jsonl");
    // A4-T03: terminal candidates rotate here so listCandidates/acceptCandidate stop re-parsing them.
    this.candidateArchivePath = join(config.dataDir, "candidates.archive.jsonl");
    // A7-T03: the store's general-purpose best-effort error/audit log — recall, mirror, correction,
    // echo, drain and extraction diagnostics all route here via logStoreError. The on-disk filename
    // stays candidate-errors.jsonl for compatibility despite the broader scope.
    this.candidateErrorPath = join(config.dataDir, "candidate-errors.jsonl");
    // T8/P9: durable echo classification records, appended before drain consumes the echo files so
    // offline label export can rebuild hit/miss/outcome after a normal drain.
    this.usageLabelPath = join(config.dataDir, "usage-labels.jsonl");
    this.pipelineStatePath = join(config.dataDir, "pipeline-state.json");
    this.corruptPath = join(config.dataDir, "corrupt-lines.jsonl");
    this.lockPath = join(config.dataDir, ".write.lock");
    this.drainLockPath = join(config.dataDir, ".drain.lock");
  }

  async appendRawEvent(event: Record<string, unknown>, budget?: OperationBudget): Promise<void> {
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

  async appendImportedEvents(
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
  async logRecall(input: {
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

  // A3-T04: `opts.embedding` lets a caller that already embedded this exact record (extractFromCheckpoint's
  // conflict-gate embed) hand the vector in instead of paying a second identical embed. It MUST be built
  // from memorySearchText(<the same normalized input>) or a future cosine gate compares mismatched text
  // ([[embedding-comparison-needs-matching-builder-text]]). `opts.skipGraphExport` defers the full-store
  // graphify re-serialize when the caller batches many remember()s and exports once at the end.
  async remember(input: MemoryInput, opts: { embedding?: number[]; skipGraphExport?: boolean } = {}): Promise<{ memory: AgentMemory; obsidianPath?: string; graphPath?: string }> {
    await mkdir(this.config.dataDir, { recursive: true });

    const now = new Date().toISOString();
    const occurredAt = input.occurredAt ? new Date(input.occurredAt).toISOString() : now;
    const normalized: Required<Omit<MemoryInput, "occurredAt" | "repoDir">> & { occurredAt: string; repoDir?: string } = {
      title: input.title,
      summary: input.summary ?? input.content ?? input.lesson ?? input.action ?? input.title,
      content: input.content ?? input.summary ?? "",
      context: input.context ?? "",
      kind: input.kind ?? "insight",
      lesson: input.lesson ?? "",
      action: input.action ?? "",
      evidence: input.evidence ?? "",
      related: input.related ?? [],
      project: input.project ?? "unknown-project",
      harness: input.harness ?? "unknown-harness",
      tags: normalizeTags(input.tags),
      importance: input.importance ?? "medium",
      source: input.source ?? "agent-report",
      state: input.state ?? "candidate",
      occurredAt,
      repoDir: input.repoDir
    };

    const embedding = opts.embedding ?? await embedText(this.config.ollamaHost, this.config.embedModel, memorySearchText(normalized));
    const id = `${occurredAt.slice(0, 10)}-${normalized.kind}-${slugify(input.title)}-${randomUUID().slice(0, 8)}`;
    const memory: AgentMemory = {
      ...normalized,
      id,
      createdAt: now,
      updatedAt: now,
      usefulness: 0,
      archiveCandidate: false,
      archiveReason: "",
      embeddingModel: this.config.embedModel,
      embeddingVersion: embeddingVersionFor(this.config.embedModel),
      embeddingDim: embedding.length,
      embedding
    };
    // A7-T02: repoNotePath is deterministic from repoDir + this record, so bake it in before the
    // append instead of patching it in with a second locked store rewrite after mirroring.
    memory.repoNotePath = repoMemoryNotePath(this.config, memory, normalized.repoDir);

    await this.appendMemory(memory);
    // A2-T04: the store jsonl is already committed above — the Obsidian/repo mirrors and the graph
    // export are advisory (mirror-note-drift contract). A mirror/graph write failure is logged and
    // swallowed, never thrown back to the caller, so a persisted memory is not lost to a mirror-dir IO
    // error (e.g. a misconfigured vault). The extraction loop wraps remember() so this failure must
    // not fail the whole window's candidate validation either.
    let obsidianPath: string | undefined;
    try {
      obsidianPath = await writeObsidianNote(this.config, memory);
      await writeRepoMemoryNote(this.config, memory, normalized.repoDir);
    } catch (error: any) {
      await this.logMirrorError(memory.id, error);
    }
    let graphPath: string | undefined;
    if (!opts.skipGraphExport) {
      try {
        graphPath = await this.exportGraph();
      } catch (error: any) {
        await this.logMirrorError(memory.id, error);
      }
    }

    return { memory, obsidianPath, graphPath };
  }

  async record(input: FailureInput): Promise<{ memory: FailureMemory; obsidianPath?: string; graphPath?: string }> {
    const task = input.task ?? input.title ?? "unknown task";
    const symptom = input.symptom ?? input.summary ?? "unspecified symptom";
    const rootCause = input.rootCause ?? input.mistake ?? "unspecified root cause";
    const preventionRule = input.preventionRule ?? input.prevention ?? input.correction ?? "Inspect the failure context before repeating the action.";
    const context = [
      input.context,
      input.failedAssumption ? `failedAssumption: ${input.failedAssumption}` : "",
      input.missingContext ? `missingContext: ${input.missingContext}` : "",
      input.missingRule ? `missingRule: ${input.missingRule}` : "",
      input.missingTest ? `missingTest: ${input.missingTest}` : "",
      input.verification ? `verification: ${input.verification}` : "",
      input.affectedFiles?.length ? `affectedFiles: ${input.affectedFiles.join(", ")}` : ""
    ].filter(Boolean).join("\n");
    const result = await this.remember({
      title: input.title ?? `Failure: ${task}`,
      summary: symptom,
      content: rootCause,
      context,
      kind: "failure",
      lesson: rootCause,
      action: preventionRule,
      evidence: JSON.stringify({
        task,
        symptom,
        rootCause,
        failedAssumption: input.failedAssumption,
        missingContext: input.missingContext,
        missingRule: input.missingRule,
        missingTest: input.missingTest,
        preventionRule,
        verification: input.verification,
        affectedFiles: input.affectedFiles ?? []
      }),
      project: input.project,
      harness: input.harness,
      tags: normalizeTags([...(input.tags ?? []), "failure"]),
      importance: input.severity,
      source: input.source,
      state: input.state,
      occurredAt: input.occurredAt,
      repoDir: input.repoDir
    });
    return { ...result, memory: result.memory as FailureMemory };
  }

  async search(
    query: string,
    options: { limit?: number; project?: string; harness?: string; tags?: string[]; kinds?: MemoryKind[]; minScore?: number; queryEmbedding?: number[] } = {}
  ): Promise<SearchResult[]> {
    // A4-T01: hot path reads the promoted-only sidecar (O(promoted)) instead of the whole store.
    const memories = await this.listPromoted();
    if (memories.length === 0) return [];

    // R11-K2: a caller that already embedded the query (hook serving both corpora) passes it through
    // so one embed call serves memory AND knowledge ranking.
    const queryEmbedding = options.queryEmbedding ?? await embedText(this.config.ollamaHost, this.config.embedModel, query);
    const tags = normalizeTags(options.tags);
    const minScore = options.minScore ?? this.config.minScore;

    // Q1: relevance-first — keep only hits clearing minScore, then order by score × boost so decay
    // signals (importance, usefulness, archive marking) reshuffle within the relevant set instead of
    // dominating it (a high-importance but irrelevant memory can never outrank a filtered-out one).
    return memories
      // A4-T08: filter on embeddingVersion (model#shape), not model alone — a text-shape bump makes old
      // vectors incomparable even under the same model, so they must drop out of ranking exactly like a
      // model swap does. Version subsumes the model check (version encodes the model).
      .filter((memory) => memory.embeddingVersion === embeddingVersionFor(this.config.embedModel) && memory.embeddingDim === queryEmbedding.length)
      .filter((memory) => !options.project || memory.project === options.project)
      .filter((memory) => !options.harness || memory.harness === options.harness)
      .filter((memory) => !options.kinds?.length || options.kinds.includes(memory.kind))
      // A4-T04: tags match as OR (ANY of the given tags), not AND — 2-3 natural tags under every()
      // silently narrowed recall to zero. No tags ⇒ no tag filter.
      .filter((memory) => tags.length === 0 || tags.some((tag) => memory.tags.includes(tag)))
      // A4-T04: precompute rankScore once (boostFactor was recomputed on every sort comparison) and
      // carry both — score is raw relevance, rankScore is what orders/displays/logs.
      .map((memory) => {
        const score = cosineSimilarity(queryEmbedding, memory.embedding);
        return { memory, score, rankScore: score * boostFactor(memory) };
      })
      .filter((result) => result.score >= minScore)
      .sort((a, b) => b.rankScore - a.rankScore)
      .slice(0, options.limit ?? 5);
  }

  // A4-T04/A4-T08: promoted memories whose embedding VERSION (model#shape) no longer matches config are
  // silently dropped from ranking (the version/dim filter in search). Surface the count so a model swap
  // OR a text-shape bump that empties recall is visible rather than looking like an empty store — the
  // report must track what search actually drops, else a shape bump would empty recall while stats say 0.
  async promotedEmbeddingMismatchCount(): Promise<number> {
    return (await this.listPromoted()).filter((memory) => memory.embeddingVersion !== embeddingVersionFor(this.config.embedModel)).length;
  }

  async expandRelated(seeds: SearchResult[], limit = 8): Promise<GraphExpansion[]> {
    return expandFromGraph(await this.listPromoted(), seeds, limit);
  }

  // A4-T01: promoted-row read for the recall hot path. Trust the sidecar only when it provably reflects
  // the current memories.jsonl (exists AND mtime >= the store's) — otherwise a missing/stale/half-written
  // sidecar falls back to a full parse+filter, so it is a pure perf cache that never changes results.
  // stat/read are lock-free (like list()); the sidecar is rewritten atomically under the write lock.
  private async listPromoted(): Promise<AgentMemory[]> {
    try {
      const generationBefore = JSON.parse(await readFile(this.promotedGenerationPath, "utf8")) as Record<string, unknown>;
      const [sidecar, store] = await Promise.all([
        stat(this.promotedPath),
        stat(this.memoryPath)
      ]);
      // ponytail: mtime-freshness gate. Correct in the normal (non-crash) path since both writes land
      // under the same lock, store first. The generation marker closes the remaining same-tick crash
      // window: source rewrite starts by marking pending and commits only after the sidecar lands.
      // Re-read the marker after the lock-free sidecar read so a concurrent generation cannot return
      // rows captured before its source rewrite.
      if (generationBefore.status === "committed" && typeof generationBefore.generation === "string"
        && generationBefore.generation.length > 0 && sidecar.mtimeMs >= store.mtimeMs) {
        const promoted = await this.readMemories(this.promotedPath, "memories.promoted.jsonl");
        const generationAfter = JSON.parse(await readFile(this.promotedGenerationPath, "utf8")) as Record<string, unknown>;
        if (generationAfter.status === "committed" && generationAfter.generation === generationBefore.generation) {
          return promoted;
        }
      }
    } catch {
      // sidecar or store missing/unstattable → rebuild from the source of truth below.
    }
    return (await this.list()).filter((memory) => memory.state === "promoted");
  }

  // A4-T01: refresh the promoted-only sidecar after a memories.jsonl write. Best-effort: the store jsonl
  // is the source of truth and listPromoted's freshness check falls back to it, so a sidecar write
  // failure only forfeits the cache (a full parse next recall), never correctness. Callers pass the exact
  // list they just wrote; ordering is irrelevant (search re-sorts).
  private async writePromotedSidecar(memories: AgentMemory[], generation: string): Promise<void> {
    try {
      const promoted = memories.filter((memory) => memory.state === "promoted");
      await this.atomicWrite(this.promotedPath, promoted.map((memory) => JSON.stringify(memory)).join("\n") + (promoted.length ? "\n" : ""));
      await this.atomicWrite(this.promotedGenerationPath, JSON.stringify({ status: "committed", generation }));
      await this.fsyncDir(dirname(this.promotedGenerationPath));
    } catch (error: any) {
      // P7: every caller holds withLock, and logMirrorError → logStoreError re-enters that
      // non-reentrant lock — the committed store write then stalls ~30s until the poller steals its
      // own lock, breaking exclusivity. Same S3 rule as quarantineLines: append lock-free (the held
      // lock already ensured dataDir) and swallow the append's own failure — diagnostics only.
      const row = JSON.stringify({ kind: "failure", type: "mirror", memoryId: "promoted-sidecar", message: error?.message ?? String(error), occurredAt: new Date().toISOString() }) + "\n";
      await appendFile(this.candidateErrorPath, row, "utf8").catch(() => undefined);
    }
  }

  async startTask(input: { task: string; project?: string; harness?: string; tags?: string[]; limit?: number }): Promise<{ session: TaskSession; memories: SearchResult[] }> {
    await this.drainPending({ deadlineAt: this.entryDrainDeadline() }); // P6: drain queued derivation before recalling. T4: bounded — the tool call must answer before the client's timeout.
    const project = input.project ?? "unknown-project";
    const harness = input.harness ?? "unknown-harness";
    const tags = normalizeTags(input.tags);
    // A3-T10: recall with the caller's real filters (undefined ⇒ no filter, begin_turn parity). The
    // "unknown-project" default belongs on the session record only — passing it to search would
    // exclude every genuinely project-scoped memory.
    const memories = await this.search(input.task, { project: input.project, harness: input.harness, tags, limit: input.limit ?? 7 });
    const session: TaskSession = {
      id: `session-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
      task: input.task,
      project,
      harness,
      tags,
      startedAt: new Date().toISOString(),
      status: "active",
      recalledMemoryIds: memories.map(({ memory }) => memory.id),
      notes: []
    };
    await this.appendSession(session);
    return { session, memories };
  }

  async finishTask(input: {
    sessionId?: string;
    task: string;
    outcome: string;
    project?: string;
    harness?: string;
    tags?: string[];
    status?: TaskSession["status"];
    learned?: string;
    nextAction?: string;
    importance?: AgentMemory["importance"];
    repoDir?: string;
    checkpoint?: boolean;
    usedMemoryIds?: string[];
  }): Promise<{ memory?: AgentMemory; session?: TaskSession; graphPath: string; alreadyFinished?: boolean; ambiguous?: boolean; credited: number; echoed: number }> {
    await this.drainPending({ deadlineAt: this.entryDrainDeadline() }); // P6: drain queued derivation before closing the session. T4: bounded like startTask.
    const echoed = input.usedMemoryIds?.length ?? 0; // A7-T06: how many ids the caller offered for credit.
    const selection = { sessionId: input.sessionId, task: input.task, project: input.project, harness: input.harness };
    const picked = selectActiveSession(await this.listSessions(), selection);
    // A3-T10: no sessionId, no scope, and multiple active sessions with no exact-task match — refuse
    // to guess rather than close/credit a parallel wave's sibling session.
    // A7-T02: a no-op return changed nothing in the store, so report the known graph path instead of
    // re-serializing the whole store just to hand back a location.
    if (picked.ambiguous) return { ambiguous: true, graphPath: graphExportPath(this.config), credited: 0, echoed };
    let session = picked.session;
    // A3-T10: a session found (by id) but already terminal reports honestly; learned cannot be
    // recorded against a closed session, so we signal it instead of a false "Updated session".
    if (session && session.status !== "active") {
      return { session, alreadyFinished: true, graphPath: graphExportPath(this.config), credited: 0, echoed };
    }

    if (input.checkpoint !== false) {
      await mkdir(this.config.dataDir, { recursive: true });
      // P6: append the marker only; the next drain (or process_pending) extracts from it.
      // P9: repoDir scopes the window's project when provided (window filter falls back gracefully
      // if it does not match the hook-recorded process.cwd).
      const checkpoint = createCheckpoint({ reason: "explicit_finish_task", payload: sanitizeEventPayload(input), harness: input.harness, cwd: input.repoDir });
      // R18-T07: this marker is a checkpoint boundary too — flush the (plain-appended) event log
      // first so the durable marker cannot claim a window whose events are still OS-buffered.
      await this.withLock(async () => {
        await this.syncFileIfExists(this.rawEventPath);
        await this.appendLineSynced(this.checkpointPath, JSON.stringify(checkpoint) + "\n");
      });
    }

    let completed = false;
    // S3: re-read sessions inside the lock (the drain above can be slow) so the finish
    // read-modify-write is atomic against concurrent writers.
    await this.withLock(async () => {
      const sessions = await this.listSessions();
      session = selectActiveSession(sessions, selection).session;
      if (!session || session.status !== "active") return;
      session.status = input.status ?? "completed";
      session.finishedAt = new Date().toISOString();
      session.notes.push(input.outcome);
      await this.writeSessions(sessions);
      completed = session.status === "completed";
    });
    let credited = 0;
    if (session && completed) {
      const recalled = new Set(session.recalledMemoryIds);
      credited = await this.markSuccessfulUse((input.usedMemoryIds ?? []).filter((id) => recalled.has(id)));
    }

    let memory: AgentMemory | undefined;
    // A7-T02: remember() already re-exports the graph; reuse its path instead of exporting a second
    // time. When nothing is remembered the store is unchanged, so return the known path.
    let graphPath: string | undefined;
    if (input.learned || input.nextAction || input.status === "failed") {
      const result = await this.remember({
        title: `Task outcome: ${input.task}`,
        summary: input.outcome,
        content: input.outcome,
        context: session ? `Session ${session.id}` : input.task,
        kind: input.status === "failed" ? "failure" : "session",
        lesson: input.learned ?? "",
        action: input.nextAction ?? "",
        related: session?.recalledMemoryIds,
        project: input.project ?? session?.project,
        harness: input.harness ?? session?.harness,
        tags: normalizeTags([...(input.tags ?? session?.tags ?? []), "session"]),
        importance: input.importance ?? (input.status === "failed" ? "high" : "medium"),
        source: "task-finish",
        state: "candidate",
        repoDir: input.repoDir
      });
      memory = result.memory;
      graphPath = result.graphPath;
    }

    return { memory, session, graphPath: graphPath ?? graphExportPath(this.config), credited, echoed };
  }

  async list(limit?: number): Promise<AgentMemory[]> {
    const memories = (await this.readMemories(this.memoryPath, "memories.jsonl"))
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

    return typeof limit === "number" ? memories.slice(0, limit) : memories;
  }

  // P6: parse + read-normalize memory rows. Unrecoverable rows (no id / no timestamp) are quarantined
  // with a reason instead of crashing every list/search/stats consumer — same S2 contract as corrupt
  // lines: the raw row is preserved in corrupt-lines.jsonl, so a later rewrite may safely drop it.
  private async readMemories(path: string, sourceFile: string): Promise<AgentMemory[]> {
    const rows = await this.parseLines(await this.readText(path), sourceFile);
    const memories: AgentMemory[] = [];
    const rejected: { line: string; reason: string }[] = [];
    for (const raw of rows) {
      const result = normalizeStoredMemory(raw);
      // Discriminate on `id` (a rejection never has one): the modern branch spreads `...raw`, so a
      // stored row that happens to carry a stray `reason` field must not be misread as a rejection.
      if ("id" in result) memories.push(result);
      else rejected.push({ line: JSON.stringify(raw), reason: result.reason });
    }
    if (rejected.length) await this.quarantineLines(sourceFile, rejected);
    return memories;
  }

  async listSessions(limit?: number): Promise<TaskSession[]> {
    const sessions = (await this.parseLines(await this.readText(this.sessionPath), "sessions.jsonl"))
      .map((raw) => normalizeStoredSession(raw))
      .filter((session): session is TaskSession => session !== undefined)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

    return typeof limit === "number" ? sessions.slice(0, limit) : sessions;
  }

  async listCandidates(options: { state?: MemoryRecordState; limit?: number } = {}): Promise<MemoryCandidate[]> {
    const candidates = (await this.readJsonLines(this.candidatePath, "candidates.jsonl"))
      .map((raw) => normalizeStoredCandidate(raw))
      .filter((candidate): candidate is MemoryCandidate => candidate !== undefined)
      .filter((candidate) => !options.state || candidate.state === options.state)
      .sort((a, b) => b.extractedAt.localeCompare(a.extractedAt));

    return typeof options.limit === "number" ? candidates.slice(0, options.limit) : candidates;
  }

  // C2: claim a gate-failed candidate (one with no memoryId) under lock, create one `validated`
  // memory outside the lock, then replace the claim with the real memoryId + state.
  async acceptCandidate(candidateId: string, reason: string): Promise<{ candidate?: MemoryCandidate; memory?: AgentMemory; graphPath: string }> {
    let candidate: MemoryCandidate | undefined;
    const claimId = `accepting-${process.pid}-${randomUUID().slice(0, 8)}`;
    await this.withLock(async () => {
      const rows = await this.readJsonLines(this.candidatePath, "candidates.jsonl");
      const next = rows.map((row) => {
        if (row.id !== candidateId) return row;
        const current = row as unknown as MemoryCandidate;
        candidate = current;
        if (current.memoryId) return row;
        candidate = { ...current, memoryId: claimId };
        return candidate as unknown as Record<string, unknown>;
      });
      if (candidate?.memoryId === claimId) await this.atomicWrite(this.candidatePath, next.map((row) => JSON.stringify(row)).join("\n") + "\n");
    });
    // A7-T02: no candidate claimed ⇒ store unchanged, so report the known graph path.
    if (!candidate) return { graphPath: graphExportPath(this.config) };
    // Already backed by a memory ⇒ not gate-failed; refuse rather than create a duplicate.
    if (candidate.memoryId !== claimId) return { candidate, graphPath: graphExportPath(this.config) };

    let memory: AgentMemory | undefined;
    let graphPath: string | undefined;
    try {
      const result = await this.remember({
        title: candidate.title,
        summary: candidate.summary,
        content: candidate.summary,
        context: `Accepted candidate ${candidate.id} (gate-failed rescue): ${reason}`,
        kind: candidate.kind,
        action: candidate.futureUse,
        evidence: candidate.evidence.text,
        project: candidate.project,
        harness: candidate.harness,
        tags: ["candidate", "accepted"],
        importance: "medium",
        source: "accept-candidate",
        state: "validated",
        occurredAt: candidate.extractedAt
      });
      memory = result.memory;
      graphPath = result.graphPath;
    } catch (error) {
      await this.clearCandidateClaim(candidateId, claimId);
      throw error;
    }

    let updated: MemoryCandidate | undefined;
    await this.withLock(async () => {
      const rows = await this.readJsonLines(this.candidatePath, "candidates.jsonl");
      const next = rows.map((row) => {
        if (row.id !== candidateId || row.memoryId !== claimId) return row;
        updated = { ...(row as unknown as MemoryCandidate), state: "validated", memoryId: memory.id };
        return updated as unknown as Record<string, unknown>;
      });
      await this.atomicWrite(this.candidatePath, next.map((row) => JSON.stringify(row)).join("\n") + "\n");
    });
    // A7-T02: remember() above already exported the graph — reuse its path, no second whole-store export.
    return { candidate: updated ?? { ...candidate, state: "validated", memoryId: memory.id }, memory, graphPath: graphPath ?? graphExportPath(this.config) };
  }

  // Retire a gate-failed candidate (no memoryId) as noise: stamp state "deprecated" plus the reason
  // as audit trail. No memory row is created; compactStore (b) rotates downward-state candidates to
  // candidates.archive.jsonl. Memory-backed candidates (including mid-accept claims) are refused —
  // deprecate_memory on the backing memory is their path.
  async rejectCandidate(candidateId: string, reason: string): Promise<{ candidate?: MemoryCandidate }> {
    let candidate: MemoryCandidate | undefined;
    await this.withLock(async () => {
      const rows = await this.readJsonLines(this.candidatePath, "candidates.jsonl");
      let changed = false;
      const next = rows.map((row) => {
        if (row.id !== candidateId) return row;
        const current = row as unknown as MemoryCandidate;
        candidate = current;
        if (current.memoryId) return row;
        candidate = { ...current, state: "deprecated", rejectedReason: reason, rejectedAt: new Date().toISOString() };
        changed = true;
        return candidate as unknown as Record<string, unknown>;
      });
      if (changed) await this.atomicWrite(this.candidatePath, next.map((row) => JSON.stringify(row)).join("\n") + "\n");
    });
    return { candidate };
  }

  private async clearCandidateClaim(candidateId: string, claimId: string): Promise<void> {
    await this.withLock(async () => {
      const rows = await this.readJsonLines(this.candidatePath, "candidates.jsonl");
      const next = rows.map((row) => {
        if (row.id !== candidateId || row.memoryId !== claimId) return row;
        const { memoryId: _memoryId, ...rest } = row;
        return rest;
      });
      await this.atomicWrite(this.candidatePath, next.map((row) => JSON.stringify(row)).join("\n") + "\n");
    });
  }

  async stats(): Promise<Record<string, unknown>> {
    const memories = await this.list();
    const sessions = await this.listSessions();
    return {
      count: memories.length,
      sessions: sessions.length,
      activeSessions: sessions.filter((session) => session.status === "active").length,
      dataDir: this.config.dataDir,
      obsidianVault: this.config.obsidianVault ?? null,
      graphifyDir: this.config.graphifyDir,
      embeddingModel: this.config.embedModel,
      // A4-T04/A4-T08: promoted rows the recall path silently drops for embedding-VERSION drift (model
      // swap or text-shape bump) — a change that empties recall shows here instead of an empty store.
      embeddingMismatch: memories.filter((memory) => memory.state === "promoted" && memory.embeddingVersion !== embeddingVersionFor(this.config.embedModel)).length,
      byKind: countBy(memories.map((memory) => memory.kind)),
      byProject: countBy(memories.map((memory) => memory.project)),
      byHarness: countBy(memories.map((memory) => memory.harness)),
      byImportance: countBy(memories.map((memory) => memory.importance)),
      byState: countBy(memories.map((memory) => memory.state)),
      byTag: countBy(memories.flatMap((memory) => memory.tags)),
      // T11: the SAME read-only snapshot the status CLI header derives (shared collectPipelineSnapshot),
      // so memory_stats and `npm run status` can never disagree on backlog/error counts.
      pipeline: await collectPipelineSnapshot(this.config.dataDir)
    };
  }

  async exportGraph(): Promise<string> {
    return writeGraphifyExport(this.config, await this.list());
  }

  async transitionMemory(id: string, state: MemoryRecordState, reason: string): Promise<{ memory?: AgentMemory; graphPath: string }> {
    if (!["validated", "promoted", "deprecated", "superseded"].includes(state)) throw new Error(`Unsupported transition target: ${state}`);
    let memory: AgentMemory | undefined;
    // S3: read-modify-write runs entirely inside the lock so a concurrent writer cannot clobber it.
    await this.withLock(async () => {
      const memories = await this.list();
      const found = memories.find((item) => item.id === id);
      if (!found) return;
      const allowed = allowedTransitions[found.state] ?? [];
      if (!allowed.includes(state)) throw new Error(`Cannot transition memory ${id} from ${found.state} to ${state}.`);
      found.state = state;
      found.updatedAt = new Date().toISOString();
      found.evidence = [found.evidence, `Lifecycle transition to ${state}: ${reason}`].filter(Boolean).join("\n");
      await this.writeMemories(memories);
      memory = found;
    });
    // Q4: refresh the mirror notes outside the lock (external IO, no store-file reads) so their
    // state/usefulness/archiveCandidate frontmatter tracks the transition instead of drifting.
    if (memory) await this.refreshMirrors([memory]);
    return { memory, graphPath: await this.exportGraph() };
  }

  // Q4: best-effort refresh of the Obsidian + repo mirror notes for memories whose frontmatter
  // fields changed. Runs outside withLock (external mirror IO, no store-file reads → no reentrancy)
  // and never rolls back the committed store state — the store jsonl is the source of truth, mirrors
  // are advisory, so a mirror write failure is logged and swallowed rather than failing the caller.
  private async refreshMirrors(memories: AgentMemory[]): Promise<void> {
    for (const memory of memories) {
      try {
        await rewriteMirrorNotes(this.config, memory);
      } catch (error: any) {
        await this.logMirrorError(memory.id, error);
      }
    }
  }

  // A2-T04: shared log-and-swallow sink for advisory mirror/graph write failures — the store jsonl is
  // the source of truth, so these never roll back committed state or fail the caller.
  private async logMirrorError(memoryId: string, error: any): Promise<void> {
    await this.logStoreError({ kind: "failure", type: "mirror", memoryId, message: error?.message ?? String(error) });
  }

  // A2-T04: apply the "contradicted" archive stamp inside one lock by re-reading the live store, so
  // the slow extraction loop's stale snapshot cannot roll back concurrent promote/usefulness/new-memory
  // writes. Mirrors markSuccessfulUse's read-modify-write-then-refresh shape.
  private async markContradicted(ids: Set<string>): Promise<void> {
    if (ids.size === 0) return;
    const touched: AgentMemory[] = [];
    await this.withLock(async () => {
      const now = new Date().toISOString();
      const memories = await this.list();
      for (const memory of memories) {
        if (!ids.has(memory.id)) continue;
        memory.archiveCandidate = true;
        memory.archiveReason = "contradicted";
        memory.archiveCandidateAt = now;
        memory.updatedAt = now;
        touched.push(memory);
      }
      if (touched.length) await this.writeMemories(memories);
    });
    // Q4: contradiction set archiveCandidate on existing store records — mirror it out (outside the lock).
    if (touched.length) await this.refreshMirrors(touched);
  }

  // A2-T04: stamp a pre-persisted candidate row to validated + its memoryId via a locked re-read/rewrite
  // (acceptCandidate's pattern), so candidates persist before the slow validation loop and a mid-loop
  // throw cannot drop the whole window's candidates.
  private async stampCandidateValidated(candidateId: string, memoryId: string): Promise<void> {
    await this.withLock(async () => {
      const rows = await this.readJsonLines(this.candidatePath, "candidates.jsonl");
      const next = rows.map((row) => (row.id === candidateId ? { ...(row as unknown as MemoryCandidate), state: "validated", memoryId } : row));
      await this.atomicWrite(this.candidatePath, next.map((row) => JSON.stringify(row)).join("\n") + "\n");
    });
  }

  private async appendMemory(memory: AgentMemory): Promise<void> {
    // A7-T02: one-line durable append. The old whole-file read + id-dup check + full rewrite added
    // nothing — ids carry a randomUUID so the dup guard could never fire (S6), list() re-sorts by
    // occurredAt on read, and writeMemories dedupes on any later rewrite. The promoted sidecar
    // (A4-T01) is NOT touched here: MemoryInput.state is candidate|validated only (types.ts trust
    // invariant 1), so appendMemory never creates a promoted row. Promotion runs solely through
    // transitionMemory → writeMemories, which rebuilds the whole sidecar; any future create-as-
    // promoted path must go through that rebuild, not a partial append onto a possibly-stale sidecar.
    await this.withLock(() => this.appendLineSynced(this.memoryPath, JSON.stringify(memory) + "\n"));
  }

  // Lock-free serialization. Only callers already inside withLock (S3 read-modify-write cycles) call
  // this. withLock guarantees dataDir.
  private async writeMemories(memories: AgentMemory[]): Promise<void> {
    const deduped = dedupeById(memories);
    const generation = randomUUID();
    // Invalidate the old sidecar before rewriting the source. A crash anywhere before the matching
    // committed marker forces listPromoted to parse the source of truth regardless of mtime.
    await this.atomicWrite(this.promotedGenerationPath, JSON.stringify({ status: "pending", generation }));
    await this.atomicWrite(this.memoryPath, deduped.slice().reverse().map((item) => JSON.stringify(item)).join("\n") + "\n");
    await this.writePromotedSidecar(deduped, generation); // A4-T01: keep the recall sidecar in step with the store.
  }

  // P6(b): correction scanning only inspects UserPromptSubmit events (user-authored), keyed off the
  // pipeline event offset. `events[index]` is the event under scan; the classifier context is the
  // window up to and including it.
  // Mirrors extractFromCheckpoint's contract: `retry` true on a retryable (Ollama-unreachable) failure
  // so the caller holds the event for the next drain; `extracted` (R10-D1) true when an LLM generate
  // call was actually made (a hint prompt reaching classification) so it charges the drain budget.
  // Non-UserPromptSubmit / no-hint events skip before any LLM call — a free advance costing no budget.
  // A3-T03: same `failed` signal as extractFromCheckpoint — a poison correction scan advances the event
  // offset but produced nothing, so runDrain counts it as a failure rather than clean progress.
  // T4: `deadlineAt` bounds the classification generate; a deadline-caused abort returns
  // { retry, deadline } so the event stays unscanned and the drain stops with its own reason.
  private async scanCorrection(events: Record<string, unknown>[], index: number, deadlineAt?: number): Promise<{ retry: boolean; extracted: boolean; failed?: string; deadline?: boolean }> {
    const event = events[index];
    if (!isCorrectionHintEvent(event)) return { retry: false, extracted: false };
    const prompt = userAuthoredText(event!.payload);

    const context = correctionContext(events, index);
    const model = this.config.extractModel;
    // R9: same fixed-budget trim as extraction so a large context window never silently amputates.
    const extractCtx = this.config.extractCtx;
    const trimmed = trimEventWindow(context, promptBudget(extractCtx), (window, dropped) => correctionPrompt(window, prompt, dropped));
    let extracted = false;
    try {
      extracted = true; // R10-D1: a hinted prompt commits an LLM classification call — charge budget.
      const workspace = windowProjectCwd(
        typeof event?.cwd === "string" ? event.cwd : undefined,
        trimmed.window,
      );
      const decision = normalizeCorrectionDecision(await generateJson(this.config.ollamaHost, model, correctionPrompt(trimmed.window, prompt, trimmed.dropped), { num_ctx: extractCtx, num_predict: RESPONSE_RESERVE, workspace }, deadlineAt !== undefined ? Math.max(1, deadlineAt - Date.now()) : undefined));
      if (!decision.isMemoryCorrection || !decision.targetQuery) return { retry: false, extracted };

      const touched: AgentMemory[] = [];
      // S3: the related-memory read-modify-write runs inside one lock (the generateJson call above
      // deliberately stays outside it so the lock is never held across a slow LLM round-trip).
      await this.withLock(async () => {
        const memories = await this.list();
        const targets = relatedMemoryIndexes(memories, decision.targetQuery);
        if (targets.length === 0) return;

        const now = new Date().toISOString();
        const annotate = (memory: AgentMemory) => {
          memory.updatedAt = now;
          // T5: corrections annotate, never overwrite summary/content (embeddings stay truthful).
          // A3-T08: append rather than overwrite — a second correction must not erase the first
          // annotation (correctionNote is the only durable trace of a non-downward correction).
          if (decision.newSummary) memory.correctionNote = [memory.correctionNote, decision.newSummary].filter(Boolean).join("\n");
          memory.evidence = [memory.evidence, `Correction: ${prompt}`].filter(Boolean).join("\n");
        };

        if (targets.length === 1) {
          // T6: blast radius is the single top-1 scored memory.
          const memory = memories[targets[0]!]!;
          annotate(memory);
          // T4: correction may only move state downward, via the transition rules.
          const target = decision.targetState;
          if (downwardStates.has(target) && (allowedTransitions[memory.state] ?? []).includes(target)) {
            memory.state = target;
            memory.archiveCandidate = true;
            memory.archiveReason = "corrected";
            memory.archiveCandidateAt = now;
          }
          touched.push(memory);
        } else {
          // T6: tied best scores are ambiguous — change no state, flag the set for review.
          for (const index of targets) {
            const memory = memories[index]!;
            annotate(memory);
            memory.archiveCandidate = true;
            memory.archiveReason = "correction-ambiguous";
            memory.archiveCandidateAt = now;
            touched.push(memory);
          }
        }
        await this.writeMemories(memories);
      });
      // Q4: correction moved state/archiveCandidate on the store records — refresh their mirrors too.
      if (touched.length) {
        await this.refreshMirrors(touched);
        await this.exportGraph();
      }
      return { retry: false, extracted };
    } catch (error: any) {
      const message = error?.message ?? String(error);
      await this.logStoreError({ kind: "failure", type: "correction", model, message });
      // T4: a deadline-aborted classification leaves the event unscanned (retry) under its own reason.
      if (isDeadlineTimeout(error, deadlineAt)) return { retry: true, extracted, failed: message, deadline: true };
      return { retry: error instanceof OllamaError && error.retryable, extracted, failed: message };
    }
  }

  private async appendSession(session: TaskSession): Promise<void> {
    // A7-T02: one-line durable append; listSessions() re-sorts by startedAt on read and
    // writeSessions dedupes by id on any later rewrite, so the read + never-firing dup check + full
    // rewrite added nothing (S6, same rationale as appendMemory). fsync'd to keep crash-safe session
    // state (an AGENTS.md non-negotiable).
    await this.withLock(() => this.appendLineSynced(this.sessionPath, JSON.stringify(session) + "\n"));
  }

  private async markSuccessfulUse(memoryIds: string[]): Promise<number> {
    if (memoryIds.length === 0) return 0;
    const ids = new Set(memoryIds);
    const touched: AgentMemory[] = [];
    // S3: read-modify-write stays inside one lock.
    await this.withLock(async () => {
      const now = new Date().toISOString();
      const memories = await this.list();
      for (const memory of memories) {
        if (!ids.has(memory.id)) continue;
        memory.usefulness += 1;
        // A3-T08: an agent's "I used it" self-report must NOT erase a user correction review flag.
        // 'corrected' is a committed downward transition — never auto-clear it (keep the flag as
        // history). 'contradicted'/'correction-ambiguous' clear only once the memory has proven
        // useful more than once (N>1 credited uses, i.e. post-increment usefulness > 1); an explicit
        // validate_memory (transitionMemory) is the other clear path. Any non-review archive flag
        // clears normally, as does the harmless no-op reset on an unflagged memory.
        const reason = memory.archiveReason;
        const keepFlag =
          memory.archiveCandidate &&
          (reason === "corrected" ||
            ((reason === "contradicted" || reason === "correction-ambiguous") && memory.usefulness <= 1));
        if (!keepFlag) {
          memory.archiveCandidate = false;
          memory.archiveReason = "";
          delete memory.archiveCandidateAt;
        }
        memory.updatedAt = now;
        touched.push(memory);
      }
      if (touched.length) await this.writeMemories(memories);
    });
    // Q4: a usefulness bump (and its archiveCandidate clear) must reach the mirror frontmatter too.
    if (touched.length) await this.refreshMirrors(touched);
    // A7-T06: report how many memories actually got credited so finish_task can echo it back.
    return touched.length;
  }

  // H3-H5 + R7-E2/E3: when a hook_stop checkpoint advances, resolve the injections it is entitled to
  // speak for (its "resolved set"), then credit their echo channels' union once. Two channels: Channel A
  // (R6) the Stop payload's { usedMemoryIds, sessionOutcome } — counted only on explicit
  // sessionOutcome:"success"; Channel B (R7) the file echoes a driverless worker appends to
  // <dataDir>/echo/<nonce>. Credit = (fileEcho ∪ payloadEcho) ∩ (union of the resolved set's
  // injectedMemoryIds, live+archive) fed to the existing markSuccessfulUse — no new counters (H4). The
  // intersection is the session-recalledMemoryIds equivalent for the hook path.
  //
  // R7-E2 nonce-first binding ladder (resolveInjectionSet): parallel waves break the Stop-to-Stop
  // temporal window — two interleaved sessions on the same harness+cwd would cross-bind. So a Stop
  // resolves its injections by explicit key first: (1) recallPointer echoed back as opaque bytes (MM
  // extracts the nonce), (2) a shared harness sessionId stamped on the evidence, and only (3) — when the
  // Stop carries neither key — the temporal Stop-to-Stop window (serial-sessions assumption). Rung 1/2
  // scope credit AND veto to exactly this session's set, so no cross-credit/cross-veto across a wave.
  //
  // E3 (control-plane veto): sessionOutcome:"error" credits nothing AND deletes THIS resolved set's
  // echo+context files uncredited (logged) — a corroborated error beats the worker's self-report; its
  // blast radius is exactly the resolved set. Absent sessionOutcome, the file echo stands on its own.
  //
  // E2 lifecycle: credit, THEN delete each consumed nonce's echo+context file. A resolved nonce whose
  // echo file is NOT written yet is left pending — a multi-Stop harness (Claude fires Stop per turn) may
  // resolve the same nonce repeatedly before the worker echoes; a nonce is only ever consumed by echo
  // processing, veto, or TTL. A crash between credit and delete re-runs this marker on the next drain and
  // can double-credit once — accepted over losing an honest echo (per
  // [[drain-credit-side-effects-inherit-crash-window]]). Best-effort/non-throwing: a failure is logged
  // but never reverts the offset advance.
  private async creditWindowEcho(checkpoint: MemoryCheckpoint, checkpoints: MemoryCheckpoint[], index: number): Promise<void> {
    try {
      const p = (checkpoint.payload && typeof checkpoint.payload === "object") ? (checkpoint.payload as Record<string, unknown>) : {};
      const sessionOutcome = p.sessionOutcome;
      // Channel A: R6 payload echo counts only on explicit success (an absent/other outcome stays silent).
      const payloadEcho = sessionOutcome === "success" && Array.isArray(p.usedMemoryIds)
        ? (p.usedMemoryIds.filter((id) => typeof id === "string") as string[])
        : [];

      // A4-T02: live-first. This Stop's injection evidence is temporally recent (it precedes the Stop),
      // so it is almost always still in the live log. Reading the (append-only) archive on every hook_stop
      // marker is the full-parse cost [[rotation-must-respect-consumer-offset-not-just-its-own]] rejects for
      // the sibling extraction path — and pruneArchives keeps the archive bounded, not zero, so the read
      // grew unbounded. Fall back to live+archive only when a keyed Stop's named injection isn't fully in
      // live (rotation may have moved it). Rung 1 (recallPointer) names an EXACT nonce set, so EVERY nonce
      // must resolve in live before we skip the archive — a single rotated-out sibling of a multi-nonce
      // pointer must still trigger the fallback, not be silently dropped. Rung 2 (sessionId) can't enumerate
      // its injections, so fall back only when the session names nothing in live at all (its per-turn
      // injections are credited while fresh, before rotation). A keyless rung-3 Stop names no key to miss and
      // its window is the recent tail, so it never pays the archive read — this removes the per-hook_stop
      // full-archive parse for the relay bookkeeping-Stop flood. Each MemoryInjection names the echo nonce +
      // context path it owns (R7-E1); the resolved set below picks which this Stop may consume.
      const { matches, keyed, requiredNonces } = resolveInjectionSet(p, checkpoint, checkpoints, index);
      let events = await this.readJsonLines(this.rawEventPath, "hook-events.jsonl");
      let needFallback = false;
      if (requiredNonces) {
        const liveNonces = new Set(events.filter((e) => e.event === "MemoryInjection" && typeof e.echoNonce === "string").map((e) => e.echoNonce as string));
        needFallback = [...requiredNonces].some((nonce) => !liveNonces.has(nonce));
      } else if (keyed) {
        needFallback = !events.some((event) => event.event === "MemoryInjection" && matches(event));
      }
      if (needFallback) {
        events = await this.readWithArchive(this.rawEventPath, this.rawEventArchivePath, "hook-events.jsonl");
      }
      const caseInsensitivePaths = process.platform === "win32";
      const attribution = collectInjectionEvidence(events, matches, caseInsensitivePaths);
      const knManifestByCwd = new Map(
        attribution.knowledgeManifests.map(({ cwd, paths }) => [cwd, paths])
      );
      const windowNonces = attribution.windows;

      // E3: a corroborated error vetoes the resolved set — credit nothing, delete its echo+context files
      // uncredited (logged). The worker may have honestly echoed, but the driver says the session failed.
      // T8/P9: the veto is itself durable signal — record each nonce (outcome "error", whatever it
      // echoed) BEFORE the discard so offline label export still sees the vetoed set after deletion.
      if (sessionOutcome === "error") {
        const labels: UsageLabelRecord[] = [];
        for (const wn of windowNonces) labels.push(this.buildUsageLabel(wn, (await this.readEchoFile(wn.nonce)) ?? [], "error"));
        await this.appendUsageLabels(labels);
        for (const { nonce } of windowNonces) await this.discardEchoFiles(nonce, true);
        return;
      }

      // E2: union file echo ∪ payload echo, gate on the resolved set's injected evidence, one
      // markSuccessfulUse. Only nonces whose echo file EXISTS are consumed (deleted) — a resolved nonce
      // with no echo yet is left pending for a later Stop or the TTL sweep (multi-Stop harness).
      const consumable: { nonce: string; cwd?: string; sessionId?: string; served: string[]; echoed: string[] }[] = [];
      const fileEchoes: string[][] = [];
      const knEchoedByCwd = new Map<string, Set<string>>();
      for (const wn of windowNonces) {
        const ids = await this.readEchoFile(wn.nonce);
        if (ids === null) continue; // echo not written yet → leave pending, do not delete its context file
        fileEchoes.push(ids);
        if (wn.cwd) {
          const echoed = planEchoCredit([], [], [ids], caseInsensitivePaths).echoedKnowledgeIds;
          const accumulated = knEchoedByCwd.get(wn.cwd) ?? new Set<string>();
          for (const id of echoed) accumulated.add(id);
          knEchoedByCwd.set(wn.cwd, accumulated);
        }
        consumable.push({ ...wn, echoed: ids });
      }
      // Knowledge entries are NOT memories — `kn:` ids never reach markSuccessfulUse (promotion state
      // untouched); they are classified into useCount/missCount separately below.
      const credited = planEchoCredit(
        attribution.evidenceIds,
        payloadEcho,
        fileEchoes,
        caseInsensitivePaths
      ).creditedMemoryIds;
      if (credited.length) {
        await this.markSuccessfulUse(credited);
        // A7-T03: a usefulness bump changes ranking inputs, so re-serialize the graphify export like the
        // correction path does — best-effort (already inside this try/catch), never fails the credit.
        await this.exportGraph();
      }
      // R11-K3: classify echoed `kn:` paths — manifest ∩ echo → useCount (hit), echo − manifest →
      // missCount (miss) — onto the index named by the injection's cwd. Runs only in this non-error
      // branch: the E3 veto above discards `kn:` classifications with the rest of the resolved set.
      for (const [cwd, echoed] of knEchoedByCwd) {
        const { hits, misses } = classifyKnowledgeEcho(
          knManifestByCwd.get(cwd) ?? [],
          [...echoed]
        );
        await this.recordKnowledgeEcho(cwd, hits, misses);
      }
      // T8/P9: durable usage label appended BEFORE the consumed echo files are deleted, so offline label
      // export can rebuild hit/miss/outcome after a normal drain. A crash between this append and the
      // delete below re-appends a fresh-id record for the same nonce on retry — the exporter dedups by
      // nonce. An append FAILURE throws into the outer catch before any delete, leaving the echo files
      // for a retry (losing the only durable copy of the signal is data loss; the retry's double credit
      // is the same accepted crash-window ceiling).
      await this.appendUsageLabels(consumable.map((wn) => this.buildUsageLabel(wn, wn.echoed, sessionOutcome === "success" ? "success" : null)));
      // credit-then-delete: the crash window between these lines is the accepted double-credit ceiling above.
      for (const { nonce } of consumable) await this.discardEchoFiles(nonce, false);
    } catch (error: any) {
      // A2-T06: the error-logging append is itself best-effort — creditWindowEcho must never throw into
      // runDrain's loop (its own catch would then have to swallow again), so route through the helper.
      await this.logStoreError({ kind: "failure", type: "echo-credit", checkpointId: checkpoint.id, message: error?.message ?? String(error) });
    }
  }

  // R11-K3: record one session's `kn:` hit/miss classification. Two effects, both observability-only
  // (v1 never boosts ranking — no feedback loop before there is data): (1) an R8-style McpRecall log
  // event (structurally out of the credit path; O2-filtered from extraction) so hit-vs-miss coverage is
  // derivable from the log alone; (2) lock-guarded RMW increments on the index keyed by THIS event's
  // cwd. Paths that resolve to no indexed doc are ignored fail-open — a torn/absent index or a stray
  // path never fails the drain (the whole call is inside creditWindowEcho's best-effort try/catch).
  private async recordKnowledgeEcho(cwd: string, hits: string[], misses: string[]): Promise<void> {
    if (hits.length === 0 && misses.length === 0) return;
    await this.appendRawEvent({
      event: "McpRecall", // NOT MemoryInjection — keeps this out of the echo-credit path and the extraction window (R8-O2).
      tool: "knowledge-echo",
      cwd,
      knowledgeHits: hits,
      knowledgeMisses: misses,
      receivedAt: new Date().toISOString()
    });
    const root = await resolveProjectRoot(cwd);
    if (!root) return; // unresolvable project identity → fail-open (the log stands; no counter lands)
    const indexPath = knowledgeIndexPath(this.config.dataDir, projectKey(root));
    const existing = await readKnowledgeIndex(indexPath);
    const hitSet = new Set(hits);
    const missSet = new Set(misses);
    // Only mutate an existing index that actually holds at least one classified path — never create an
    // empty index file, and never bump a path the index does not know (fail-open).
    if (!existing?.docs.some((doc) => hitSet.has(doc.path) || missSet.has(doc.path))) return;
    await this.updateKnowledgeIndex(indexPath, (index) => ({
      root: index?.root ?? projectKey(root),
      docs: (index?.docs ?? []).map((doc) =>
        hitSet.has(doc.path) ? { ...doc, useCount: doc.useCount + 1 }
          : missSet.has(doc.path) ? { ...doc, missCount: doc.missCount + 1 }
            : doc)
    }));
  }

  // R7-E2: parse a file echo tolerantly — one id per line, whitespace trimmed, blanks dropped. Unknown ids
  // survive here and fail the caller's intersection against injected evidence. Returns null when the file
  // does not exist (vs [] for an empty file) so the caller can leave a resolved-but-unechoed nonce pending.
  private async readEchoFile(nonce: string): Promise<string[] | null> {
    try {
      return parseEchoIds(await readFile(join(this.config.dataDir, "echo", nonce), "utf8"));
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
  }

  // T8/P9: build one durable classification record for a nonce about to be consumed. hits/misses mirror
  // the exporter's manifest∩echo test (kn: paths normalized on both sides; personal ids have no miss
  // channel, so an unserved personal echo lands in neither) — echoedIds keeps the raw lines so the
  // exporter can reclassify against its own spine.
  private buildUsageLabel(wn: InjectionWindow, echoed: string[], outcome: "success" | "error" | null): UsageLabelRecord {
    const recordedAt = new Date().toISOString();
    return buildUsageLabel(wn, echoed, outcome, {
      id: `ul-${recordedAt.slice(0, 10)}-${randomUUID().slice(0, 8)}`,
      recordedAt,
    }, process.platform === "win32");
  }

  // T8/P9: append-only usage-labels.jsonl. NOT best-effort on its own — the caller relies on a throw
  // here reaching creditWindowEcho's outer catch BEFORE the echo files are deleted, so a failed append
  // never silently consumes the only copy of the signal.
  private async appendUsageLabels(records: UsageLabelRecord[]): Promise<void> {
    if (records.length === 0) return;
    const text = records.map((record) => JSON.stringify(record) + "\n").join("");
    await this.withLock(() => appendFile(this.usageLabelPath, text, "utf8"));
  }

  // R7-E2/E3: delete a window nonce's echo + context file after it is credited (or error-vetoed). rm
  // force-ignores a missing file so the call is idempotent across the credit-then-delete crash window and
  // the fail-open case where only one of the two files was written. A veto is logged; a normal credit is not.
  private async discardEchoFiles(nonce: string, veto: boolean): Promise<void> {
    await rm(join(this.config.dataDir, "echo", nonce), { force: true });
    await rm(join(this.config.dataDir, "context", `${nonce}.md`), { force: true });
    if (veto) {
      // R20-T01: a veto is the driver-said-error audit trail (its echo/context files were discarded
      // uncredited), not a store failure — classify info so it never inflates the "err" health count.
      await this.logStoreError({ kind: "info", type: "echo-veto", nonce });
    }
  }

  // R7-E2: sweep context/ and echo/ so neither directory accumulates. A file older than the TTL was never
  // credit-deleted — either an orphan (its MemoryInjection evidence never landed, e.g. E1 fail-open) or an
  // abandoned session whose closing hook_stop never arrived. TTL-gating (not immediate orphan deletion)
  // deliberately spares a context file in the race window between the hook's writeContext and its later
  // evidence append. Best-effort: a file vanishing mid-sweep (a concurrent credit-delete) is not an error.
  private async sweepEchoFiles(): Promise<void> {
    const ttlMs = Number.isFinite(this.config.echoTtlMs) ? this.config.echoTtlMs : 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    for (const dir of ["context", "echo"]) {
      const dirPath = join(this.config.dataDir, dir);
      let entries: string[];
      try {
        entries = await readdir(dirPath);
      } catch {
        continue; // directory not created yet → nothing to sweep
      }
      // A7-T03: batch this dir pass's orphan log rows into ONE lock section instead of taking the write
      // lock once per orphan (a pileup of expired files would otherwise serialize dozens of lock cycles).
      const orphans: StoreErrorRow[] = [];
      for (const name of entries) {
        const filePath = join(dirPath, name);
        try {
          const info = await stat(filePath);
          if (!info.isFile() || now - info.mtimeMs <= ttlMs) continue;
          await rm(filePath, { force: true });
          orphans.push({ kind: "info", type: "echo-orphan", file: `${dir}/${name}`, ageMs: now - info.mtimeMs });
        } catch {
          // best-effort: skip a file that vanished or could not be stat'd.
        }
      }
      await this.logStoreError(orphans); // one lock section per dir; a no-op when nothing expired
    }
  }

  // Q3/F3: begin_turn is session-less by design (start_task is the only session creator, per R4), but
  // its recalled ids must still be creditable when an agent-owned session is open. Union them into the
  // active session matching project+harness, preferring an exact task match and falling back to the
  // newest (listSessions is newest-first) — the SAME tiebreaker finishTask.findSession uses, so both
  // ends agree on which session gets credited. No matching session → no-op: hook-only injection has no
  // usefulness signal by design, and we never create a session here.
  async registerRecalls(memoryIds: string[], scope: { task?: string; project?: string; harness?: string }): Promise<void> {
    if (memoryIds.length === 0) return;
    // S3: read-modify-write of the session stays inside one lock (writeSessions is lock-free).
    await this.withLock(async () => {
      const sessions = await this.listSessions();
      const plan = planRecallRegistration(sessions, memoryIds, scope);
      if (plan) await this.writeSessions(plan.sessions);
    });
  }

  // Lock-free session serialization — only caller (finishTask) writes inside its own lock.
  private async writeSessions(sessions: TaskSession[]): Promise<void> {
    await this.atomicWrite(this.sessionPath, dedupeById(sessions).reverse().map((item) => JSON.stringify(item)).join("\n") + "\n");
  }

  // P6: lazy derivation drain. Processes unextracted checkpoint markers and unscanned
  // UserPromptSubmit correction hints, persisting progress offsets atomically. Never throws — drain
  // failures are logged and the invoking tool proceeds. Concurrent calls coalesce onto one run.
  // R10-D3: process_pending passes { waitForLock: true } — it exists to drain, so it may wait briefly
  // for the drain lock. Entry drains (start_task/begin_turn/finish_task) skip instantly if another
  // process holds it (see acquireDrainLock). T4: `deadlineAt` is the absolute wall-clock bound MCP
  // entries pass so one drain cannot outlive the client's tool timeout; a concurrent caller coalescing
  // onto an in-flight run inherits that run's deadline (both callers share the same timeout class).
  async drainPending(opts?: { waitForLock?: boolean; deadlineAt?: number }): Promise<DrainSummary> {
    if (this.draining) return this.draining;
    this.draining = this.runDrain(opts?.waitForLock === true, opts?.deadlineAt).finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }

  // R16-S3: drain the pending pipeline to completion — the "drain it all" valve. Repeats drainPending
  // rounds while the budget keeps stopping short of the end (process_pending's loop-until-empty valve,
  // now shared with the dist/drain.js CLI — no duplicated loop logic). A round that stops for any other
  // reason (nothing pending / retryable Ollama outage / lock-held) ends the loop. This is a thin wrapper:
  // no new offset/lock/rotation logic — drainPending already guarantees idempotent advance, crash-safe
  // offset, and the cross-process drain lock; waitForLock absorbs lock contention exactly as process_pending
  // did. The loop keys on budgetExhausted (not "pending remains") so a retryable Ollama outage stops
  // instead of spinning against a dead daemon — see [[process-pending-loop-must-key-on-budget-not-pending]].
  async drainAll(opts?: { waitForLock?: boolean; deadlineAt?: number }): Promise<DrainAllSummary> {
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

  // T4: absolute deadline for one MCP-entry drain, measured from now. The `??` fallback keeps direct
  // MemoryStore fixtures (which construct partial configs) bounded like loadConfig-built stores —
  // see [[loadconfig-default-consolidation-breaks-direct-store-fixtures]].
  private entryDrainDeadline(): number {
    return Date.now() + (this.config.drainDeadlineMs ?? 90_000);
  }

  private async runDrain(waitForLock: boolean, deadlineAt?: number): Promise<DrainSummary> {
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
          for (let i = cpOffset; i <= run.runEnd; i++) {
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
        for (; evOffset < events.length; evOffset++) {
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
  private async logStoreError(entry: StoreErrorRow | StoreErrorRow[]): Promise<void> {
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

  private async readPipelineState(): Promise<{ checkpointOffset: number; eventOffset: number; reset: boolean }> {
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

  private async writePipelineState(state: { checkpointOffset: number; eventOffset: number }): Promise<void> {
    await this.withLock(() => this.atomicWrite(this.pipelineStatePath, JSON.stringify(state)));
  }

  // C4: cap the live event/checkpoint logs. Everything runs under one lock (reads are lock-free per
  // S3, so readJsonLines here won't deadlock) so appendRawEvent can't slip a line in between the
  // read and the rewrite and get truncated away. Only records the offset has already passed are
  // rotated (cut clamped to the offset), so no unprocessed marker is ever archived out of drain's
  // reach. Crash order is archive → persist offsets → shrink live: a crash before shrinking leaves a
  // full live file with a smaller offset, so the next drain re-derives already-seen records (the
  // at-most-once gates absorb it) instead of skipping unprocessed ones.
  private async rotatePending(checkpointOffset: number, eventOffset: number): Promise<void> {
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
  private async pruneArchives(): Promise<void> {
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
  private async compactStore(): Promise<void> {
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

  // C4: a candidate's evidence ids must resolve even after rotation moved their records to the
  // .archive.jsonl sibling — search the archive and the live log together.
  async resolveEvidence(candidate: MemoryCandidate): Promise<{ checkpoint?: Record<string, unknown>; events: Record<string, unknown>[] }> {
    const events = await this.readWithArchive(this.rawEventPath, this.rawEventArchivePath, "hook-events.jsonl");
    const checkpoints = await this.readWithArchive(this.checkpointPath, this.checkpointArchivePath, "checkpoints.jsonl");
    const eventById = new Map(events.map((event) => [event.id, event]));
    return {
      checkpoint: checkpoints.find((checkpoint) => checkpoint.id === candidate.evidence.checkpointId),
      events: candidate.evidence.eventIds.map((id) => eventById.get(id)).filter((event): event is Record<string, unknown> => event !== undefined)
    };
  }

  private async readWithArchive(livePath: string, archivePath: string, sourceFile: string): Promise<Record<string, unknown>[]> {
    const archived = await this.readJsonLines(archivePath, sourceFile);
    const live = await this.readJsonLines(livePath, sourceFile);
    return [...archived, ...live];
  }

  // `retry` is true when extraction failed for a retryable reason (Ollama unreachable) so the caller
  // leaves the marker for the next drain; false on success or a non-retryable (poison) failure that
  // advances. `extracted` (R10-D1) is true when an LLM generate call was actually made — success or a
  // poison failure that still burned the generate timeout — so the caller can charge it against the
  // drain budget; empty-window advances leave it false and cost no budget.
  // A3-T03: `failed` carries the error message when this checkpoint's extraction hit an error (poison or
  // retryable); it is absent on every clean/skipped path. runDrain uses it (with `retry`) to count poison
  // failures and surface the last error, so a poison-advanced marker is no longer reported as healthy progress.
  // T4: `deadlineAt` bounds the generate call and each candidate embed at the remaining window. The
  // checkpoint semantics split on durability: a deadline DURING generate returns { retry, deadline }
  // (nothing persisted — the marker stays pending, its evidence window intact); a deadline AFTER the
  // candidate JSONL append returns { retry: false, deadline, deferred } (the marker advances; the
  // unvalidated candidates stay in the review queue with no duplicate re-extraction).
  private async extractFromCheckpoint(checkpoint: MemoryCheckpoint, previousCheckpoint?: MemoryCheckpoint, deadlineAt?: number): Promise<{ retry: boolean; extracted: boolean; failed?: string; deadline?: boolean; deferred?: number }> {
    const model = this.config.extractModel;
    let extracted = false;
    // A3-T04: hoisted so the deferred graphify export in `finally` still fires when a retryable
    // OllamaError aborts the candidate loop after some memories were already remember()'d — matching the
    // prior per-remember export's coverage, just batched to one call.
    let validatedAny = false;
    try {
      // P8: events since the previous checkpoint, filtered to the checkpoint's originating
      // harness + cwd, capped to the most recent 50.
      const until = checkpoint.receivedAt;
      // Guard an inverted boundary: an explicit_finish_task marker carries a wall-clock receivedAt
      // that can read later than a subsequent hook event under clock skew. If the previous boundary
      // is not strictly before this one, drop the lower bound rather than emptying the window.
      const since = previousCheckpoint && previousCheckpoint.receivedAt < until ? previousCheckpoint.receivedAt : undefined;
      // R8-O2: drop MM's own bookkeeping events (McpRecall recall logs, MemoryInjection evidence)
      // before building the window — they are not conversation evidence, so a local LLM extracting
      // "durable memories" would just be reading MM's diary. Filtering here (not after slicing) also
      // stops them from consuming the -50 window slots or rescuing an empty cwd-scoped window (F1).
      // Echo-intersection evidence gathering still reads MemoryInjection elsewhere; only this
      // extraction window is filtered.
      // A3-T05: read live + archive so bounded rotation (rotatePending, below) that ran while this
      // checkpoint was still pending — e.g. an Ollama-down machine whose live log ballooned past the
      // cap — cannot carve events out of this extraction window. The receivedAt (since/until) filter
      // still bounds the set; the archive just restores any window events rotation already moved
      // (same guarantee creditWindowEcho/resolveEvidence give their evidence reads). Dedup by id: a
      // crash between rotation's archive-append and live-shrink leaves rotated events in BOTH files, and
      // unlike resolveEvidence's id-keyed Map this path slices the raw list, so an undeduped duplicate
      // would consume the -50 window slots twice and be fed to the model twice.
      const seenEventIds = new Set<string>();
      const allEvents = (await this.readWithArchive(this.rawEventPath, this.rawEventArchivePath, "hook-events.jsonl")).filter(
        (event) => {
          if (event.event === "McpRecall" || event.event === "MemoryInjection") return false;
          if (typeof event.id !== "string") return true; // legacy id-less events are each distinct — never collapsed
          if (seenEventIds.has(event.id)) return false;
          seenEventIds.add(event.id);
          return true;
        }
      );
      const timeWindow = allEvents.filter((event) => {
        const at = String(event.receivedAt ?? "");
        // A7-T03: same rule as the echo window — a receivedAt-less event can't be time-bounded, so skip it.
        if (!at) return false;
        if (until && at > until) return false;
        if (since && at <= since) return false;
        return true;
      });
      // Scope to the checkpoint's originating harness + cwd (P8's cross-project guarantee).
      let scoped = timeWindow;
      if (checkpoint.harness) scoped = scoped.filter((event) => event.harness === checkpoint.harness);
      if (checkpoint.cwd) scoped = scoped.filter((event) => event.cwd === checkpoint.cwd);
      // F1 (R4 §Acceptance: extraction never attributes a memory to the wrong project): when the
      // checkpoint pins a cwd, project derives from that cwd — so an empty scoped window must NOT
      // fall back to the unscoped time window, or events from another repo sharing this dataDir
      // (a hook-less finish_task(repoDir=B) draining while repo A's hook events are live) would be
      // extracted and tagged project=B. Skip extraction for the marker (advance as poison, log to
      // candidate-errors). The fallback stays only for cwd-less markers, which pin no project.
      if (checkpoint.cwd && scoped.length === 0) {
        await this.logStoreError({ kind: "skip", checkpointId: checkpoint.id, model, message: `scoping-empty: no events matched harness/cwd (${checkpoint.cwd}); skipped extraction to avoid cross-project attribution` });
        return { retry: false, extracted: false };
      }
      let window = (scoped.length > 0 ? scoped : timeWindow).slice(-50);
      if (window.length === 0) return { retry: false, extracted: false };
      if (checkpoint.reason === "hook_stop" && isBookkeepingOnlyWindow(window)) {
        await this.logStoreError({ kind: "skip", checkpointId: checkpoint.id, model, message: "bookkeeping-only: Stop-only window skipped extraction" });
        return { retry: false, extracted: false };
      }
      // R9: trim the window to the fixed context budget so Ollama never silently drops the oldest
      // prompt tokens. Oldest-first, loudly noted; eventIds/windowStart below reflect only the kept
      // events so a candidate never cites evidence the model never saw.
      const extractCtx = this.config.extractCtx;
      const trimmed = trimEventWindow(window, promptBudget(extractCtx), candidatePrompt);
      window = trimmed.window;

      // P9: project derived from the window's cwd, harness from the checkpoint's originating event.
      const workspace = windowProjectCwd(checkpoint.cwd, window);
      const project = windowProject(checkpoint.cwd, window);
      const harness = typeof checkpoint.harness === "string" ? checkpoint.harness : (typeof window.at(-1)?.harness === "string" ? (window.at(-1)!.harness as string) : "unknown-harness");

      extracted = true; // R10-D1: past every empty-window guard, an LLM call is now committed — charge budget.
      const output = await generateJson(this.config.ollamaHost, model, candidatePrompt(window, trimmed.dropped), { num_ctx: extractCtx, num_predict: RESPONSE_RESERVE, workspace }, deadlineAt !== undefined ? Math.max(1, deadlineAt - Date.now()) : undefined);
      const rawCandidateCount = Array.isArray((output as any)?.candidates) ? (output as any).candidates.length : 0;
      const candidates = normalizeCandidates(output, {
        checkpointId: checkpoint.id,
        eventIds: window.map((event, index) => (typeof event.id === "string" ? event.id : `legacy-event-${index}`)),
        windowStart: String(window[0]?.receivedAt ?? ""),
        windowEnd: String(window.at(-1)?.receivedAt ?? ""),
        model,
        project,
        harness
      });
      // A3-T04: normalizeCandidates bounds the list to CANDIDATE_CAP. Log only when the cap is actually
      // saturated (valid candidates hit the ceiling), not merely when the raw list was long — a long raw
      // list of mostly-invalid items truncates to fewer than the cap and drops nothing worth flagging.
      if (candidates.length === CANDIDATE_CAP) {
        await this.logStoreError({ kind: "info", type: "candidate-cap", checkpointId: checkpoint.id, model, message: `candidate list capped at ${CANDIDATE_CAP} (LLM returned ${rawCandidateCount} raw)` });
      }
      // A2-T04: persist the candidates BEFORE the slow validation loop so a mid-loop throw cannot drop
      // the whole window's candidates (durability invariant 5). state/memoryId are stamped afterward via
      // stampCandidateValidated's locked rewrite.
      // ponytail: on a generate-ok-then-retryable-embed-outage retry, the re-drain re-generates fresh
      // (new-uuid) candidate rows, leaving this pass's unstamped rows orphaned in candidates.jsonl —
      // inert bloat (only acceptCandidate reads them, by id). Losing candidates is worse than bloat, so
      // that trade is deliberate; the memory-level re-derivation dedup lands in A2-T05.
      if (candidates.length) {
        await this.withLock(() => appendFile(this.candidatePath, candidates.map((candidate) => JSON.stringify(candidate)).join("\n") + "\n", "utf8"));
      }
      const memories = await this.list();
      const contradictedIds = new Set<string>();
      // T4: from here the candidates are durable, so a deadline no longer holds the marker pending —
      // it stops the (per-candidate embed) validation loop and defers the rest to the review queue.
      let deferred = 0;
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]!;
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) { deferred = candidates.length - i; break; }
        // A2-T04: each candidate's validation is isolated — a non-retryable throw on one (bad embed,
        // mirror IO) is logged and skipped so the others still validate. A retryable Ollama outage
        // rethrows to hold the whole window pending for the next drain (no partial advance).
        try {
          // Q5: conflict detection is embedding-based. Build the memory input once and embed the exact
          // text remember() will store (same field shape → same memorySearchText render), so the two
          // sides of the cosine comparison are comparable instead of diverging on empty vs filled lines.
          const memoryInput: MemoryInput = {
            title: candidate.title,
            summary: candidate.summary,
            content: candidate.summary,
            context: `Candidate ${candidate.id} from checkpoint ${checkpoint.id}`,
            kind: candidate.kind,
            action: candidate.futureUse,
            evidence: candidate.evidence.text,
            project: candidate.project,
            harness: candidate.harness,
            tags: ["candidate", "validated"],
            importance: "medium",
            source: "candidate-extraction",
            state: "validated",
            occurredAt: candidate.extractedAt
          };
          const candidateEmbedding = await embedText(this.config.ollamaHost, this.config.embedModel, memorySearchText(memoryInput), deadlineAt !== undefined ? Math.max(1, deadlineAt - Date.now()) : undefined);
          if (canValidateCandidate(candidate, candidateEmbedding, memories, embeddingVersionFor(this.config.embedModel))) {
            // A3-T04: reuse the conflict-gate embedding (same memoryInput → same memorySearchText) instead of
            // re-embedding identical text, and defer the full-store graphify export to one call after the loop.
            const { memory } = await this.remember(memoryInput, { embedding: candidateEmbedding, skipGraphExport: true });
            memories.push(memory);
            validatedAny = true;
            await this.stampCandidateValidated(candidate.id, memory.id); // C1: candidate is now navigable to its memory.
          } else {
            // Collect contradicted ids only; apply them once, outside this snapshot, via markContradicted's
            // locked re-read so a concurrent write is not clobbered by the stale `memories` snapshot.
            for (const marked of markContradictedMemories(candidate, candidateEmbedding, memories, embeddingVersionFor(this.config.embedModel))) {
              contradictedIds.add(marked.id);
            }
          }
        } catch (error: any) {
          if (error instanceof OllamaError && error.retryable) throw error;
          // T4: an embed aborted by the deadline is deferral (this candidate included), not a poison skip.
          if (isDeadlineTimeout(error, deadlineAt)) { deferred = candidates.length - i; break; }
          await this.logStoreError({ kind: "failure", checkpointId: checkpoint.id, candidateId: candidate.id, model, message: error?.message ?? String(error) });
        }
      }
      await this.markContradicted(contradictedIds);
      if (deferred > 0) {
        await this.logStoreError({ kind: "info", type: "deadline-deferred", checkpointId: checkpoint.id, model, message: `drain deadline reached during candidate validation; ${deferred} candidate(s) left unvalidated in the review queue` });
        return { retry: false, extracted, deadline: true, deferred };
      }
      return { retry: false, extracted };
    } catch (error: any) {
      const message = error?.message ?? String(error);
      await this.logStoreError({ kind: "failure", checkpointId: checkpoint.id, model, message });
      // T4: a generate aborted by the deadline persisted nothing — hold the marker pending (retry)
      // under its own stop reason so the evidence window is retried, not lost or poison-advanced.
      if (isDeadlineTimeout(error, deadlineAt)) return { retry: true, extracted, failed: message, deadline: true };
      // A retryable break ignores `extracted` (the marker stays pending); a poison advance that already
      // burned a generate call charges budget so the timeout latency counts against the ceiling.
      return { retry: error instanceof OllamaError && error.retryable, extracted, failed: message };
    } finally {
      // A3-T04: one graphify export for the whole window instead of one per validated candidate (each
      // re-serializes the entire store). In `finally` so a memory persisted before a retryable-abort still
      // gets its graph update. Advisory like remember()'s own export — log and swallow.
      if (validatedAny) {
        try {
          await writeGraphifyExport(this.config, await this.list());
        } catch (error: any) {
          await this.logMirrorError("extraction-graph-export", error);
        }
      }
    }
  }

  // R11-K1: the knowledge index is multi-writer state (a hook persisting embeds vs the drain
  // incrementing K3 counters, plus hooks of unrelated sessions on the same repo), so every mutation
  // is a read-modify-write under the SAME cross-process write lock as every other store mutation,
  // landed with the atomic write-rename. Embed calls stay OUTSIDE the lock (lock per persist, not
  // across the loop) — the locked section is sub-ms file IO, matching withLock's stale-steal safety.
  async updateKnowledgeIndex(indexPath: string, mutate: (index: KnowledgeIndex | undefined) => KnowledgeIndex, budget?: OperationBudget): Promise<void> {
    await this.withLock(async () => {
      await mkdir(dirname(indexPath), { recursive: true });
      await this.atomicWrite(indexPath, JSON.stringify(mutate(await readKnowledgeIndex(indexPath))));
    }, budget?.deadlineAt);
  }

  // A7-T02: durable one-line append. memories.jsonl is the source-of-truth store, so the append
  // path must keep the power-loss safety A2-T02 gave its full-rewrite path: fsync the appended data,
  // and — only when this call created the file — fsync the directory so the new file's dir entry
  // survives a crash (mirrors atomicWrite's memoryPath/pipelineStatePath dir-fsync; an append to an
  // existing file changes no dir entry). Callers hold withLock.
  private async appendLineSynced(path: string, line: string): Promise<void> {
    const created = !(await stat(path).then(() => true).catch(() => false));
    const handle = await open(path, "a");
    try {
      await handle.writeFile(line, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (created) await this.fsyncDir(dirname(path));
  }

  // R18-T07: fsync an existing file without appending — flushes every buffered plain append (fsync
  // is per-file, not per-handle). No-op when the file does not exist yet (an eventless marker has
  // nothing to flush). Callers hold withLock.
  private async syncFileIfExists(path: string): Promise<void> {
    let handle;
    try {
      handle = await open(path, "r+"); // "r+" (not "r"): Windows FlushFileBuffers needs write access; ENOENT → no-op (unlike "a", never creates)
    } catch (error: any) {
      if (error?.code === "ENOENT") return;
      throw error; // any other failure must not silently drop the durability contract
    }
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  // S1: full-file rewrites land via a same-dir tmp file + rename, so a crash leaves either the
  // old or the new file intact — never a half-written one.
  private async atomicWrite(path: string, contents: string): Promise<void> {
    const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      const handle = await open(tmp, "w");
      try {
        await handle.writeFile(contents, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.renameWithRetry(tmp, path);
      if (path === this.memoryPath || path === this.pipelineStatePath) await this.fsyncDir(dirname(path));
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async renameWithRetry(from: string, to: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(from, to);
        return;
      } catch (error: any) {
        if (!["EACCES", "EPERM"].includes(error?.code) || attempt >= 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  private async fsyncDir(path: string): Promise<void> {
    try {
      const handle = await open(path, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error: any) {
      if (!["EISDIR", "EINVAL", "ENOTSUP", "EPERM"].includes(error?.code)) throw error;
    }
  }

  private async readText(path: string): Promise<string> {
    try {
      return await readFile(path, "utf8");
    } catch (error: any) {
      if (error?.code === "ENOENT") return "";
      throw error;
    }
  }

  // S2: a JSON.parse failure on one line skips that line and quarantines the raw text to
  // corrupt-lines.jsonl (with source + timestamp) instead of aborting the whole read. Because the
  // corrupt line is preserved here, a later rewrite (which serializes only the parsed records) can
  // safely drop it — it was already quarantined, not silently lost.
  private async parseLines(contents: string, sourceFile: string): Promise<Record<string, unknown>[]> {
    const parsed: Record<string, unknown>[] = [];
    const corrupt: string[] = [];
    for (const line of contents.split(/\r?\n/)) {
      if (!line) continue;
      try {
        parsed.push(JSON.parse(line));
      } catch {
        corrupt.push(line);
      }
    }
    if (corrupt.length) await this.quarantineLines(sourceFile, corrupt.map((line) => ({ line })));
    return parsed;
  }

  // S2/P6: lock-free quarantine append. Reads run inside withLock (rewrite paths call list()), so
  // reentering withLock here would deadlock — append is exceptional and idempotent enough; a
  // concurrent-process double-append is harmless. Dedup against already-quarantined raw lines so a
  // persistent bad line that survives many reads (before the next rewrite drops it) does not bloat
  // the quarantine log.
  private async quarantineLines(sourceFile: string, entries: { line: string; reason?: string }[]): Promise<void> {
    await mkdir(this.config.dataDir, { recursive: true });
    const seen = new Set(
      (await this.readText(this.corruptPath))
        .split(/\r?\n/)
        .filter(Boolean)
        .map((entry) => {
          try {
            return String((JSON.parse(entry) as { line?: unknown }).line ?? "");
          } catch {
            return entry;
          }
        })
    );
    const fresh = entries.filter((entry) => !seen.has(entry.line));
    if (!fresh.length) return;
    const quarantinedAt = new Date().toISOString();
    await appendFile(this.corruptPath, fresh.map(({ line, reason }) => JSON.stringify({ sourceFile, line, ...(reason ? { reason } : {}), quarantinedAt })).join("\n") + "\n", "utf8");
  }

  private async readJsonLines(path: string, sourceFile: string): Promise<Record<string, unknown>[]> {
    return this.parseLines(await this.readText(path), sourceFile);
  }

  // T3: `deadlineAt` bounds only the lock WAIT — an already-acquired section always runs (sub-ms IO).
  // A wait past the deadline throws with code STORE_LOCK_TIMEOUT instead of stealing a live fresh lock.
  private async withLock<T>(fn: () => Promise<T>, deadlineAt?: number): Promise<T> {
    // The lock dir lives inside dataDir and is acquired non-recursively, so dataDir must exist first.
    await mkdir(this.config.dataDir, { recursive: true });
    const metaPath = join(this.lockPath, "meta.json");
    const deadline = Math.min(Date.now() + WRITE_LOCK_WAIT_MS, deadlineAt ?? Infinity);
    for (;;) {
      try {
        await mkdir(this.lockPath);
        // S4: stamp holder identity so a crashed or hung holder's lock can be reclaimed.
        const identity = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
        try {
          await writeFile(metaPath, identity, "utf8");
        } catch (error) {
          await rm(this.lockPath, { recursive: true, force: true });
          throw error;
        }
        try {
          return await fn();
        } finally {
          await this.releaseOwnedLock(this.lockPath, metaPath, identity);
        }
      } catch (error: any) {
        if (error?.code !== "EEXIST") throw error;
        // S4: reclaim the lock when the holder pid is dead or the lock is older than 30s; else wait.
        if (await this.stealIfStale(this.lockPath, metaPath, WRITE_LOCK_STALE_MS)) continue;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    const timeout: NodeJS.ErrnoException = new Error(`Timed out waiting for store lock: ${this.lockPath}`);
    timeout.code = STORE_LOCK_TIMEOUT;
    throw timeout;
  }

  // R10-D3: acquire the dedicated drain lock, reusing the write lock's mkdir + meta.json + stale-steal
  // infra on a separate path. Non-blocking by default: on contention with a live, fresh holder it returns
  // null so the caller SKIPS its drain (someone else is on it). process_pending passes wait=true and polls
  // briefly. The stale threshold is 5 min — generous enough for a budgeted drain round (budget × generate
  // timeout) so a slow-but-live drainer is never stolen from, while a crashed holder is still reclaimed.
  // Returns a release fn on success, or null when the lock is held (skip). Drain LLM calls run WHILE this
  // lock is held (unlike withLock's sub-ms sections), which is why its stale threshold is far larger.
  private async acquireDrainLock(wait: boolean): Promise<{ release: () => Promise<void>; refresh: () => Promise<void> } | null> {
    await mkdir(this.config.dataDir, { recursive: true });
    const metaPath = join(this.drainLockPath, "meta.json");
    const deadline = wait ? Date.now() + 500 : 0; // process_pending waits ~0.5s; entry drains skip on first miss
    for (;;) {
      try {
        await mkdir(this.drainLockPath);
        // Stamp a unique identity and release only while we still own it: if this round outlives the stale
        // threshold, another drainer may steal + re-acquire, and an unconditional rm would delete THEIR
        // fresh lock and let two drainers run. Ownership-checked release shrinks that race from a whole LLM
        // round to two file ops (any residual double-extraction is absorbed by the at-most-once offset gates).
        // A2-T06: the identity is mutable — refresh() rewrites createdAt between markers so a slow-but-live
        // drainer (per-candidate embed/remember calls the stale-budget math never counted) isn't judged
        // stale. Hold it in a box both closures share so release compares against the LATEST identity.
        const box = { identity: JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) };
        try {
          await writeFile(metaPath, box.identity, "utf8");
        } catch (error) {
          await rm(this.drainLockPath, { recursive: true, force: true });
          throw error;
        }
        return {
          // Read box.identity at release time so a refresh()-updated stamp is the one compared.
          release: () => this.releaseOwnedLock(this.drainLockPath, metaPath, box.identity),
          refresh: () => this.refreshDrainLock(metaPath, box)
        };
      } catch (error: any) {
        if (error?.code !== "EEXIST") throw error;
        // A crashed/hung holder (dead pid or lock older than the stale threshold) is reclaimed, then the
        // next iteration re-acquires. A live, fresh holder means someone is draining — skip once the
        // (possibly zero) wait window is spent instead of blocking the tool call behind Ollama.
        if (await this.stealIfStale(this.drainLockPath, metaPath, DRAIN_LOCK_STALE_MS)) continue;
        if (Date.now() >= deadline) return null;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  private async stealIfStale(lockPath: string, metaPath: string, staleMs: number): Promise<boolean> {
    let meta: { pid?: number; createdAt?: string };
    try {
      meta = JSON.parse(await readFile(metaPath, "utf8"));
    } catch {
      try {
        if (Date.now() - (await stat(lockPath)).mtimeMs <= staleMs) return false;
      } catch {
        return false;
      }
      return this.claimAndRemoveStaleLock(lockPath);
    }
    // Guard pid > 0 so a malformed meta can't route process.kill at a process group (0/-1).
    const holderDead = typeof meta.pid === "number" && meta.pid > 0 && !isProcessAlive(meta.pid);
    const createdAtMs = typeof meta.createdAt === "string" ? Date.parse(meta.createdAt) : NaN;
    if (!Number.isFinite(createdAtMs)) {
      return holderDead ? this.claimAndRemoveStaleLock(lockPath) : false;
    }
    const ageMs = Date.now() - createdAtMs;
    if (ageMs <= staleMs && !holderDead) return false;
    return this.claimAndRemoveStaleLock(lockPath);
  }

  private async claimAndRemoveStaleLock(lockPath: string): Promise<boolean> {
    const claimedPath = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      await rename(lockPath, claimedPath);
    } catch {
      return false;
    }
    await rm(claimedPath, { recursive: true, force: true });
    return true;
  }

  private async releaseOwnedLock(lockPath: string, metaPath: string, identity: string): Promise<void> {
    try {
      if (await readFile(metaPath, "utf8") === identity) await rm(lockPath, { recursive: true, force: true });
    } catch {
      // Already stolen or partially acquired; not ours to release.
    }
  }

  // A2-T06: push the drain lock's createdAt forward so stealIfStale measures age from the LAST progress,
  // not from acquisition — a live drainer grinding a long backlog (unbudgeted per-candidate embed/remember
  // work the stale-budget math ignores) stays fresh instead of being stolen from. Best-effort and
  // ownership-checked: if we no longer own the meta (already stolen), leave the successor's lock untouched.
  private async refreshDrainLock(metaPath: string, box: { identity: string }): Promise<void> {
    try {
      if (await readFile(metaPath, "utf8") !== box.identity) return; // stolen — do not clobber the successor
      const next = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
      await writeFile(metaPath, next, "utf8");
      box.identity = next;
    } catch {
      // best-effort: a failed refresh just means the stale timer isn't reset this round.
    }
  }
}

const WRITE_LOCK_STALE_MS = 30_000;
const WRITE_LOCK_WAIT_MS = WRITE_LOCK_STALE_MS + 5_000;

// R10-D3: stale threshold for the drain lock. Unlike the write lock (sub-ms sections, 30s), a drain holds
// this across its LLM extraction calls, so the threshold must clear the longest gap BETWEEN refresh()
// calls — one marker's extraction (generate ≤60s + per-candidate embeds), not the whole budgeted round,
// since refresh() resets the timer after every extraction. 5 min covers that with margin, and a crashed
// holder is still reclaimed.
const DRAIN_LOCK_STALE_MS = 5 * 60_000;

// A4-T02: archive retention window as a multiple of the live eventLogCap. It must stay comfortably above
// the largest batch rotation moves in one drain (bounded deferral lets the live log reach 4× cap before
// rotating) so pruneArchives never trims records rotation just archived for resolveEvidence. 10× bounds
// archive growth at ~10× the live log while preserving the recent evidence a live-first + fallback read needs.
const ARCHIVE_RETENTION_MULTIPLE = 10;

function isProcessAlive(pid: number): boolean {
  try {
    // Signal 0 tests existence without delivering a signal.
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // ESRCH → no such process (dead); EPERM → exists but not signalable (alive).
    return error?.code === "EPERM";
  }
}
