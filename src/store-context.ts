import { type MemoryCheckpoint } from "./checkpoints.js";
import type { AppConfig } from "./config.js";
import { type KnowledgeIndex } from "./knowledge.js";
import type { UsageLabelRecord } from "./label-export.js";
import {
  type OperationBudget
} from "./persistence.js";
import { type DrainAllSummary, type DrainSummary } from "./pipeline.js";
import {
  type InjectionWindow
} from "./store-attribution.js";
import type { SearchOptions } from "./types.js";
import { type AgentMemory, type FailureInput, type FailureMemory, type GraphExpansion, type MemoryCandidate, type MemoryInput, type MemoryRecordState, type SearchResult, type TaskSession } from "./types.js";

/** Internal structural contract; MemoryStore remains the sole state/lock owner. */
export interface StoreContext {
  readonly config: AppConfig;
  readonly memoryPath: string;
  readonly promotedPath: string;
  readonly promotedGenerationPath: string;
  readonly sessionPath: string;
  readonly rawEventPath: string;
  readonly rawEventArchivePath: string;
  readonly checkpointPath: string;
  readonly checkpointArchivePath: string;
  readonly candidatePath: string;
  readonly candidateArchivePath: string;
  readonly candidateErrorPath: string;
  readonly usageLabelPath: string;
  readonly pipelineStatePath: string;
  readonly corruptPath: string;
  readonly lockPath: string;
  readonly drainLockPath: string;
  draining?: Promise<DrainSummary>;
  appendRawEvent(event: Record<string, unknown>, budget?: OperationBudget): Promise<void>;
  appendImportedEvents(events: Record<string, unknown>[], budget?: OperationBudget): Promise<{ stored: number; duplicates: number }>;
  logRecall(input: {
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
  }, budget?: OperationBudget): Promise<void>;
  remember(input: MemoryInput, opts?: { embedding?: number[]; skipGraphExport?: boolean }): Promise<{ memory: AgentMemory; obsidianPath?: string; graphPath?: string }>;
  record(input: FailureInput): Promise<{ memory: FailureMemory; obsidianPath?: string; graphPath?: string }>;
  search(query: string, options?: SearchOptions): Promise<SearchResult[]>;
  promotedEmbeddingMismatchCount(): Promise<number>;
  expandRelated(seeds: SearchResult[], limit?: number): Promise<GraphExpansion[]>;
  listPromoted(): Promise<AgentMemory[]>;
  writePromotedSidecar(memories: AgentMemory[], generation: string): Promise<void>;
  startTask(input: { task: string; project?: string; harness?: string; tags?: string[]; limit?: number }): Promise<{ session: TaskSession; memories: SearchResult[] }>;
  finishTask(input: {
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
  }): Promise<{ memory?: AgentMemory; session?: TaskSession; graphPath: string; alreadyFinished?: boolean; ambiguous?: boolean; credited: number; echoed: number }>;
  list(limit?: number): Promise<AgentMemory[]>;
  readMemories(path: string, sourceFile: string): Promise<AgentMemory[]>;
  listSessions(limit?: number): Promise<TaskSession[]>;
  listCandidates(options?: { state?: MemoryRecordState; limit?: number }): Promise<MemoryCandidate[]>;
  acceptCandidate(candidateId: string, reason: string): Promise<{ candidate?: MemoryCandidate; memory?: AgentMemory; graphPath: string }>;
  rejectCandidate(candidateId: string, reason: string): Promise<{ candidate?: MemoryCandidate }>;
  clearCandidateClaim(candidateId: string, claimId: string): Promise<void>;
  stats(): Promise<Record<string, unknown>>;
  exportGraph(): Promise<string>;
  transitionMemory(id: string, state: MemoryRecordState, reason: string): Promise<{ memory?: AgentMemory; graphPath: string }>;
  refreshMirrors(memories: AgentMemory[]): Promise<void>;
  logMirrorError(memoryId: string, error: any): Promise<void>;
  markContradicted(ids: Set<string>): Promise<void>;
  stampCandidateValidated(candidateId: string, memoryId: string): Promise<void>;
  appendMemory(memory: AgentMemory): Promise<void>;
  writeMemories(memories: AgentMemory[]): Promise<void>;
  scanCorrection(events: Record<string, unknown>[], index: number, deadlineAt?: number): Promise<{ retry: boolean; extracted: boolean; failed?: string; deadline?: boolean }>;
  appendSession(session: TaskSession): Promise<void>;
  markSuccessfulUse(memoryIds: string[]): Promise<number>;
  creditWindowEcho(checkpoint: MemoryCheckpoint, checkpoints: MemoryCheckpoint[], index: number): Promise<void>;
  recordKnowledgeEcho(cwd: string, hits: string[], misses: string[]): Promise<void>;
  readEchoFile(nonce: string): Promise<string[] | null>;
  buildUsageLabel(wn: InjectionWindow, echoed: string[], outcome: "success" | "error" | null): UsageLabelRecord;
  appendUsageLabels(records: UsageLabelRecord[]): Promise<void>;
  discardEchoFiles(nonce: string, veto: boolean): Promise<void>;
  sweepEchoFiles(): Promise<void>;
  registerRecalls(memoryIds: string[], scope: { task?: string; project?: string; harness?: string }): Promise<void>;
  writeSessions(sessions: TaskSession[]): Promise<void>;
  drainPending(opts?: { waitForLock?: boolean; deadlineAt?: number }): Promise<DrainSummary>;
  drainAll(opts?: { waitForLock?: boolean; deadlineAt?: number }): Promise<DrainAllSummary>;
  entryDrainDeadline(): number;
  runDrain(waitForLock: boolean, deadlineAt?: number): Promise<DrainSummary>;
  logStoreError(entry: StoreErrorRow | StoreErrorRow[]): Promise<void>;
  readPipelineState(): Promise<{ checkpointOffset: number; eventOffset: number; reset: boolean }>;
  writePipelineState(state: { checkpointOffset: number; eventOffset: number }): Promise<void>;
  rotatePending(checkpointOffset: number, eventOffset: number): Promise<void>;
  pruneArchives(): Promise<void>;
  compactStore(): Promise<void>;
  resolveEvidence(candidate: MemoryCandidate): Promise<{ checkpoint?: Record<string, unknown>; events: Record<string, unknown>[] }>;
  readWithArchive(livePath: string, archivePath: string, sourceFile: string): Promise<Record<string, unknown>[]>;
  extractFromCheckpoint(checkpoint: MemoryCheckpoint, previousCheckpoint?: MemoryCheckpoint, deadlineAt?: number): Promise<{ retry: boolean; extracted: boolean; failed?: string; deadline?: boolean; deferred?: number }>;
  updateKnowledgeIndex(indexPath: string, mutate: (index: KnowledgeIndex | undefined) => KnowledgeIndex, budget?: OperationBudget): Promise<void>;
  appendLineSynced(path: string, line: string): Promise<void>;
  syncFileIfExists(path: string): Promise<void>;
  atomicWrite(path: string, contents: string): Promise<void>;
  renameWithRetry(from: string, to: string): Promise<void>;
  fsyncDir(path: string): Promise<void>;
  readText(path: string): Promise<string>;
  parseLines(contents: string, sourceFile: string): Promise<Record<string, unknown>[]>;
  quarantineLines(sourceFile: string, entries: { line: string; reason?: string }[]): Promise<void>;
  readJsonLines(path: string, sourceFile: string): Promise<Record<string, unknown>[]>;
  withLock<T>(fn: () => Promise<T>, deadlineAt?: number): Promise<T>;
  acquireDrainLock(wait: boolean): Promise<{ release: () => Promise<void>; refresh: () => Promise<void> } | null>;
  stealIfStale(lockPath: string, metaPath: string, staleMs: number): Promise<boolean>;
  claimAndRemoveStaleLock(lockPath: string): Promise<boolean>;
  releaseOwnedLock(lockPath: string, metaPath: string, identity: string): Promise<void>;
  refreshDrainLock(metaPath: string, box: { identity: string }): Promise<void>;
}
export type StoreErrorKind = "skip" | "info" | "failure";
export type StoreErrorRow = { kind: StoreErrorKind } & Record<string, unknown>;
