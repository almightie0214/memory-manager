import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type MemoryCheckpoint } from "./checkpoints.js";
import type { AppConfig } from "./config.js";
import { readKnowledgeIndex, type KnowledgeIndex } from "./knowledge.js";
import type { UsageLabelRecord } from "./label-export.js"; // type-only: erased at runtime, no module cycle
import { setLlmDataDir } from "./ollama.js";
import type { StoreContext } from "./store-context.js";
import * as echoes from "./store-echoes.js";
import * as storeEvents from "./store-events.js";
import * as extraction from "./store-extraction.js";
import * as lifecycle from "./store-lifecycle.js";
import * as pipeline from "./store-pipeline.js";
import * as records from "./store-records.js";
import * as retrieval from "./store-retrieval.js";
import * as storeSessions from "./store-sessions.js";
import type { SearchOptions } from "./types.js";
import { type AgentMemory, type FailureInput, type FailureMemory, type GraphExpansion, type MemoryCandidate, type MemoryInput, type MemoryRecordState, type SearchResult, type TaskSession } from "./types.js";
// A7-T04: pure extraction/correction/ranking helpers live in extraction.ts (this-independent, no store
// module-graph deps) so verify:offline can import them lean. MemoryStore consumes them from here.
// T11: drain summary types/rendering and the lock/row persistence contract live in their pure seam
// modules (design plan §6). MemoryStore consumes them from here; the re-exports keep every existing
// public import path (index.ts, drain.ts, hook.ts, tests) stable.
import {
  STORE_LOCK_TIMEOUT,
  type OperationBudget
} from "./persistence.js";
import { type DrainAllSummary, type DrainSummary } from "./pipeline.js";
import {
  type InjectionWindow
} from "./store-attribution.js";
export { STORE_LOCK_TIMEOUT, type OperationBudget } from "./persistence.js";
export { formatDrainAllReport, type DrainAllSummary, type DrainStopReason, type DrainSummary } from "./pipeline.js";
// index.ts and status.ts import projectFromCwd from store.js — re-export keeps that path stable.
export { projectFromCwd } from "./extraction.js";

// A4-T08: the effective embedding identity is (model, text shape). embeddingVersion stamps BOTH so a
// change to either invalidates old vectors for the exclusion gates (search filter, conflict/dedup).
// Bump EMBED_TEXT_SHAPE whenever memorySearchText's field layout changes: old-shape rows then fall out
// of ranking rather than skewing cosines against fresh rows. Re-embedding legacy rows is a non-goal —
// they simply drop out (surfaced by embeddingMismatch); a model/shape swap is a swap, not a migration.
export { embeddingVersionFor } from "./store-retrieval.js";

// R20-T01: severity of a store error/audit row, assigned at write time. `failure` is a real fault the
// "err" health count sums (invalid JSON, timeout, unreachable, mirror, echo-credit, correction, drain,
// recall-log write). `skip` is a deliberate non-extraction (bookkeeping-only / scoping-empty). `info` is
// a non-fault notice (candidate-cap, deadline-deferred, echo-orphan, echo-veto). skip/info are the
// free-advance and GC audit trail — recorded, not dropped, and tallied outside the failure count.
export type StoreErrorKind = "skip" | "info" | "failure";
type StoreErrorRow = { kind: StoreErrorKind } & Record<string, unknown>;

export class MemoryStore {
  // Type-only bridge to internal capabilities: the receiver is still this exact store.
  // Private visibility stays on the facade; modules never create state or acquire extra locks.
  private get context(): StoreContext { return this as unknown as StoreContext; }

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
    return storeEvents.appendRawEvent.call(this.context, event, budget);
  }

  async appendImportedEvents(
    events: Record<string, unknown>[],
    budget?: OperationBudget
  ): Promise<{ stored: number; duplicates: number }> {
    return storeEvents.appendImportedEvents.call(this.context, events, budget);
  }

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
    return storeEvents.logRecall.call(this.context, input, budget);
  }

  async remember(input: MemoryInput, opts: { embedding?: number[]; skipGraphExport?: boolean } = {}): Promise<{ memory: AgentMemory; obsidianPath?: string; graphPath?: string }> {
    return lifecycle.remember.call(this.context, input, opts);
  }

  async record(input: FailureInput): Promise<{ memory: FailureMemory; obsidianPath?: string; graphPath?: string }> {
    return lifecycle.record.call(this.context, input);
  }

  async search(
    query: string,
    options: SearchOptions = {}
  ): Promise<SearchResult[]> {
    return retrieval.search.call(this.context, query, options);
  }

  async promotedEmbeddingMismatchCount(): Promise<number> {
    return retrieval.promotedEmbeddingMismatchCount.call(this.context);
  }

  async expandRelated(seeds: SearchResult[], limit = 8): Promise<GraphExpansion[]> {
    return retrieval.expandRelated.call(this.context, seeds, limit);
  }

  private async listPromoted(): Promise<AgentMemory[]> {
    return retrieval.listPromoted.call(this.context);
  }

  private async writePromotedSidecar(memories: AgentMemory[], generation: string): Promise<void> {
    return records.writePromotedSidecar.call(this.context, memories, generation);
  }

  async startTask(input: { task: string; project?: string; harness?: string; tags?: string[]; limit?: number }): Promise<{ session: TaskSession; memories: SearchResult[] }> {
    return storeSessions.startTask.call(this.context, input);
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
    return storeSessions.finishTask.call(this.context, input);
  }

  async list(limit?: number): Promise<AgentMemory[]> {
    return records.list.call(this.context, limit);
  }

  private async readMemories(path: string, sourceFile: string): Promise<AgentMemory[]> {
    return records.readMemories.call(this.context, path, sourceFile);
  }

  async listSessions(limit?: number): Promise<TaskSession[]> {
    return storeSessions.listSessions.call(this.context, limit);
  }

  async listCandidates(options: { state?: MemoryRecordState; limit?: number } = {}): Promise<MemoryCandidate[]> {
    return lifecycle.listCandidates.call(this.context, options);
  }

  async acceptCandidate(candidateId: string, reason: string): Promise<{ candidate?: MemoryCandidate; memory?: AgentMemory; graphPath: string }> {
    return lifecycle.acceptCandidate.call(this.context, candidateId, reason);
  }

  async rejectCandidate(candidateId: string, reason: string): Promise<{ candidate?: MemoryCandidate }> {
    return lifecycle.rejectCandidate.call(this.context, candidateId, reason);
  }

  private async clearCandidateClaim(candidateId: string, claimId: string): Promise<void> {
    return lifecycle.clearCandidateClaim.call(this.context, candidateId, claimId);
  }

  async stats(): Promise<Record<string, unknown>> {
    return records.stats.call(this.context);
  }

  async exportGraph(): Promise<string> {
    return records.exportGraph.call(this.context);
  }

  async transitionMemory(id: string, state: MemoryRecordState, reason: string): Promise<{ memory?: AgentMemory; graphPath: string }> {
    return lifecycle.transitionMemory.call(this.context, id, state, reason);
  }

  private async refreshMirrors(memories: AgentMemory[]): Promise<void> {
    return lifecycle.refreshMirrors.call(this.context, memories);
  }

  private async logMirrorError(memoryId: string, error: any): Promise<void> {
    return lifecycle.logMirrorError.call(this.context, memoryId, error);
  }

  private async markContradicted(ids: Set<string>): Promise<void> {
    return lifecycle.markContradicted.call(this.context, ids);
  }

  private async stampCandidateValidated(candidateId: string, memoryId: string): Promise<void> {
    return lifecycle.stampCandidateValidated.call(this.context, candidateId, memoryId);
  }

  private async appendMemory(memory: AgentMemory): Promise<void> {
    return records.appendMemory.call(this.context, memory);
  }

  private async writeMemories(memories: AgentMemory[]): Promise<void> {
    return records.writeMemories.call(this.context, memories);
  }

  private async scanCorrection(events: Record<string, unknown>[], index: number, deadlineAt?: number): Promise<{ retry: boolean; extracted: boolean; failed?: string; deadline?: boolean }> {
    return extraction.scanCorrection.call(this.context, events, index, deadlineAt);
  }

  private async appendSession(session: TaskSession): Promise<void> {
    return storeSessions.appendSession.call(this.context, session);
  }

  private async markSuccessfulUse(memoryIds: string[]): Promise<number> {
    return lifecycle.markSuccessfulUse.call(this.context, memoryIds);
  }

  private async creditWindowEcho(checkpoint: MemoryCheckpoint, checkpoints: MemoryCheckpoint[], index: number): Promise<void> {
    return echoes.creditWindowEcho.call(this.context, checkpoint, checkpoints, index);
  }

  private async recordKnowledgeEcho(cwd: string, hits: string[], misses: string[]): Promise<void> {
    return echoes.recordKnowledgeEcho.call(this.context, cwd, hits, misses);
  }

  private async readEchoFile(nonce: string): Promise<string[] | null> {
    return echoes.readEchoFile.call(this.context, nonce);
  }

  private buildUsageLabel(wn: InjectionWindow, echoed: string[], outcome: "success" | "error" | null): UsageLabelRecord {
    return echoes.buildUsageLabel.call(this.context, wn, echoed, outcome);
  }

  private async appendUsageLabels(records: UsageLabelRecord[]): Promise<void> {
    return echoes.appendUsageLabels.call(this.context, records);
  }

  private async discardEchoFiles(nonce: string, veto: boolean): Promise<void> {
    return echoes.discardEchoFiles.call(this.context, nonce, veto);
  }

  private async sweepEchoFiles(): Promise<void> {
    return echoes.sweepEchoFiles.call(this.context);
  }

  async registerRecalls(memoryIds: string[], scope: { task?: string; project?: string; harness?: string }): Promise<void> {
    return storeSessions.registerRecalls.call(this.context, memoryIds, scope);
  }

  private async writeSessions(sessions: TaskSession[]): Promise<void> {
    return storeSessions.writeSessions.call(this.context, sessions);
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

  async drainAll(opts?: { waitForLock?: boolean; deadlineAt?: number }): Promise<DrainAllSummary> {
    return pipeline.drainAll.call(this.context, opts);
  }

  // T4: absolute deadline for one MCP-entry drain, measured from now. The `??` fallback keeps direct
  // MemoryStore fixtures (which construct partial configs) bounded like loadConfig-built stores —
  // see [[loadconfig-default-consolidation-breaks-direct-store-fixtures]].
  private entryDrainDeadline(): number {
    return Date.now() + (this.config.drainDeadlineMs ?? 90_000);
  }

  private async runDrain(waitForLock: boolean, deadlineAt?: number): Promise<DrainSummary> {
    return pipeline.runDrain.call(this.context, waitForLock, deadlineAt);
  }

  private async logStoreError(entry: StoreErrorRow | StoreErrorRow[]): Promise<void> {
    return storeEvents.logStoreError.call(this.context, entry);
  }

  private async readPipelineState(): Promise<{ checkpointOffset: number; eventOffset: number; reset: boolean }> {
    return pipeline.readPipelineState.call(this.context);
  }

  private async writePipelineState(state: { checkpointOffset: number; eventOffset: number }): Promise<void> {
    return pipeline.writePipelineState.call(this.context, state);
  }

  private async rotatePending(checkpointOffset: number, eventOffset: number): Promise<void> {
    return pipeline.rotatePending.call(this.context, checkpointOffset, eventOffset);
  }

  private async pruneArchives(): Promise<void> {
    return pipeline.pruneArchives.call(this.context);
  }

  private async compactStore(): Promise<void> {
    return pipeline.compactStore.call(this.context);
  }

  async resolveEvidence(candidate: MemoryCandidate): Promise<{ checkpoint?: Record<string, unknown>; events: Record<string, unknown>[] }> {
    return storeEvents.resolveEvidence.call(this.context, candidate);
  }

  private async readWithArchive(livePath: string, archivePath: string, sourceFile: string): Promise<Record<string, unknown>[]> {
    return storeEvents.readWithArchive.call(this.context, livePath, archivePath, sourceFile);
  }

  private async extractFromCheckpoint(checkpoint: MemoryCheckpoint, previousCheckpoint?: MemoryCheckpoint, deadlineAt?: number): Promise<{ retry: boolean; extracted: boolean; failed?: string; deadline?: boolean; deferred?: number }> {
    return extraction.extractFromCheckpoint.call(this.context, checkpoint, previousCheckpoint, deadlineAt);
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
    for (let attempt = 0;;attempt++) {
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
