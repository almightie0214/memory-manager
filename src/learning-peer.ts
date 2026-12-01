import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DELIVERY_RECEIPT_SCHEMA, LEARNING_BUNDLE_SCHEMA, LESSON_CANDIDATE_SCHEMA, LearningPeerError,
  bundleError, canonicalBundleDigest, canonicalJson, canonicalSnapshot, constantTimeEqual, exactKeys,
  isBoundedCanonicalInput, isConnection, isHandshakeRequest, isLessonExtraction, isRecallScope, isSession,
  lessonLineageBody, mac, safeBundleId, safeDigest, signHandshakeRequest, signLessonDecisionRequest,
  signRecallUseRequest, signRivalryCapsuleRequest, validDate, validDigest, validId, validLessonAction,
  validLessonIdList, validReason, without,
  type BundleExtractionPacket, type DeliveryReceipt, type HandshakeRequest,
  type IngestRequest, type LearningEvidenceBundle, type LearningPeerOptions, type LearningPeerSession,
  type LessonDecisionReceipt, type LessonDecisionRequest, type LessonListItem, type LessonPage,
  type PersistedLesson, type PromotedRecallSnapshot, type RecallAttribution, type RecallScope,
  type RecallUseEcho, type RecallUseRequest, type RivalryCapsule, type RivalryCapsuleRequest
} from "./learning-peer-wire.js";
import {
  allowedActions, assertAttributionQuota as assertStateAttributionQuota,
  assertExtractionClaimFitsQuota as assertStateExtractionClaimFitsQuota, assertPersistedStateQuota,
  buildRecallSnapshotState, createRivalryCapsuleState, decodePersistedState, decideLessonState,
  emptyPersistedState, extractionQuotaFailure as buildExtractionQuotaFailure, lessonBacklog,
  prunePersistedState, recordRecallUseState, stateFitsQuota,
  type PersistedState, type QuarantineRecord, type QuarantineState
} from "./learning-peer-state.js";

export { LEARNING_BUNDLE_SCHEMA, PEER_HANDSHAKE_SCHEMA, DELIVERY_RECEIPT_SCHEMA, PROMOTED_RECALL_SNAPSHOT_SCHEMA, RECALL_USE_ECHO_SCHEMA, RIVALRY_CAPSULE_SCHEMA, LEARNING_EVIDENCE_KINDS, LESSON_STATES, LearningPeerError, canonicalJson, signHandshakeRequest, canonicalBundleDigest, signIngestRequest, signLessonDecisionRequest, signRecallUseRequest, signRivalryCapsuleRequest, verifyDeliveryReceipt } from "./learning-peer-wire.js";
export type { LearningPeerConnection, HandshakeRequest, LearningPeerSession, LearningEvidenceKind, LearningEvidence, LearningEvidenceBundle, IngestRequest, BundleExtractionPacket, LessonState, LessonAction, RecallScope, LessonCandidate, LessonExtraction, PersistedLesson, LessonDecisionRequest, LessonDecisionReceipt, ExtractorBenchmark, LessonListItem, LessonPage, RecallLessonLineage, PromotedRecallSnapshot, RecallUseEcho, RecallUseRequest, RivalryCapsule, RivalryCapsuleRequest, RecallAttribution, DeliveryReceipt, LearningPeerOptions } from "./learning-peer-wire.js";

const MIN_BENCHMARK_SCORE = 0.9, DEFAULT_MAX_RECORDS = 10_000;
const DEFAULT_MAX_STATE_BYTES = 16 * 1024 * 1024, DEFAULT_HANDSHAKE_SKEW_MS = 5 * 60_000;
const DEFAULT_MAX_HANDSHAKE_NONCES = 10_000, DEFAULT_MAX_QUARANTINE_RECORDS = 1_000;
const DEFAULT_MAX_QUARANTINE_BYTES = 1 * 1024 * 1024, DEFAULT_QUARANTINE_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_MAX_RECALL_LESSONS = 20, DEFAULT_MAX_RECALL_SNAPSHOTS = 100;
const DEFAULT_MAX_ATTRIBUTION_RECORDS = 1_000, DEFAULT_MAX_ATTRIBUTION_BYTES = 4 * 1024 * 1024;
const DEFAULT_ATTRIBUTION_RETENTION_MS = 90 * 24 * 60 * 60_000, DEFAULT_EXTRACTION_LEASE_MS = 5 * 60_000;
const DEFAULT_EXTRACTION_TIMEOUT_MS = 2 * 60_000, DEFAULT_MAX_CONCURRENT_EXTRACTIONS = 1;
const MAX_RECALL_LESSONS = 1_000, MAX_RECALL_SNAPSHOTS = 1_000, MAX_ATTRIBUTION_RECORDS = 10_000;
const MAX_ATTRIBUTION_BYTES = 16 * 1024 * 1024, MAX_CONCURRENT_EXTRACTIONS = 32;
const MAX_RECALL_SNAPSHOT_TTL_MS = 365 * 24 * 60 * 60_000;

export function createLearningPeer(options: LearningPeerOptions): LearningPeer {
  return new LearningPeer(options);
}

export class LearningPeer {
  private readonly statePath: string;
  private readonly quarantinePath: string;
  private readonly lockPath: string;
  private readonly now: () => Date;
  private readonly extractionRuns = new Map<string, Promise<void>>();
  private readonly extractorInvocations = new Set<Promise<unknown>>();
  private extractionPump?: Promise<void>;

  constructor(private readonly options: LearningPeerOptions) {
    if (!isConnection(options.connection) || !positiveInteger(options.maxRecords, DEFAULT_MAX_RECORDS)
      || !positiveInteger(options.maxStateBytes, DEFAULT_MAX_STATE_BYTES) || !positiveInteger(options.handshakeSkewMs, DEFAULT_HANDSHAKE_SKEW_MS)
      || !positiveInteger(options.maxHandshakeNonces, DEFAULT_MAX_HANDSHAKE_NONCES) || !positiveInteger(options.maxQuarantineRecords, DEFAULT_MAX_QUARANTINE_RECORDS)
      || !positiveInteger(options.maxQuarantineBytes, DEFAULT_MAX_QUARANTINE_BYTES) || !positiveInteger(options.quarantineRetentionMs, DEFAULT_QUARANTINE_RETENTION_MS)
      || !boundedPositiveInteger(options.recallSnapshotTtlMs, 60 * 60_000, MAX_RECALL_SNAPSHOT_TTL_MS)
      || !boundedPositiveInteger(options.maxRecallLessons, DEFAULT_MAX_RECALL_LESSONS, MAX_RECALL_LESSONS)
      || !boundedPositiveInteger(options.maxRecallSnapshots, DEFAULT_MAX_RECALL_SNAPSHOTS, MAX_RECALL_SNAPSHOTS)
      || !boundedPositiveInteger(options.maxAttributionRecords, DEFAULT_MAX_ATTRIBUTION_RECORDS, MAX_ATTRIBUTION_RECORDS)
      || !boundedPositiveInteger(options.maxAttributionBytes, Math.min(DEFAULT_MAX_ATTRIBUTION_BYTES, Math.floor((options.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES) / 2)), MAX_ATTRIBUTION_BYTES)
      || (options.maxAttributionBytes ?? Math.min(DEFAULT_MAX_ATTRIBUTION_BYTES, Math.floor((options.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES) / 2))) >= (options.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES)
      || !positiveInteger(options.attributionRetentionMs, DEFAULT_ATTRIBUTION_RETENTION_MS)
      || !positiveInteger(options.extractionLeaseMs, DEFAULT_EXTRACTION_LEASE_MS)
      || !positiveInteger(options.extractorTimeoutMs, DEFAULT_EXTRACTION_TIMEOUT_MS)
      || (options.extractorTimeoutMs ?? DEFAULT_EXTRACTION_TIMEOUT_MS) > (options.extractionLeaseMs ?? DEFAULT_EXTRACTION_LEASE_MS)
      || !boundedPositiveInteger(options.maxConcurrentExtractions, DEFAULT_MAX_CONCURRENT_EXTRACTIONS, MAX_CONCURRENT_EXTRACTIONS)
      || (options.recallPolicyRevision !== undefined && !validId(options.recallPolicyRevision))) {
      throw new LearningPeerError("learning peer connection or limits configuration is invalid");
    }
    this.statePath = join(options.dataDir, "learning-peer-ingest.json");
    this.quarantinePath = join(options.dataDir, "learning-peer-quarantine.jsonl");
    this.lockPath = join(options.dataDir, ".learning-peer-ingest.lock");
    this.now = options.now ?? (() => new Date());
  }

  async handshake(request: HandshakeRequest): Promise<LearningPeerSession> {
    if (!isBoundedCanonicalInput(request)) {
      throw new LearningPeerError("handshake authentication failed");
    }
    const snapshot = canonicalSnapshot(request);
    const secret = await this.resolveSecret();
    this.assertConnectionActive();
    if (!isHandshakeRequest(snapshot) || !constantTimeEqual(snapshot.mac, signHandshakeRequest(without(snapshot, "mac"), secret))) {
      throw new LearningPeerError("handshake authentication failed");
    }
    const connection = this.options.connection;
    if (snapshot.connectionRevision !== connection.revision || snapshot.producer !== connection.producer
      || snapshot.consumer !== connection.consumer || snapshot.project !== connection.project || snapshot.channel !== connection.channel) {
      throw new LearningPeerError("handshake peer, project, channel, or connection revision is not allowed");
    }
    if (!snapshot.bundleSchemas.includes(LEARNING_BUNDLE_SCHEMA) || !connection.bundleSchemas.includes(LEARNING_BUNDLE_SCHEMA)
      || !snapshot.receiptSchemas.includes(DELIVERY_RECEIPT_SCHEMA) || !connection.receiptSchemas.includes(DELIVERY_RECEIPT_SCHEMA)) {
      throw new LearningPeerError("handshake has no compatible bundle or receipt schema");
    }
    if (Math.abs(this.now().getTime() - Date.parse(snapshot.sentAt)) > this.handshakeSkewMs()) {
      throw new LearningPeerError("handshake sentAt is outside the allowed freshness window");
    }

    await mkdir(this.options.dataDir, { recursive: true });
    return this.withLock(async () => {
      this.assertConnectionActive();
      if (Math.abs(this.now().getTime() - Date.parse(snapshot.sentAt)) > this.handshakeSkewMs()) {
        throw new LearningPeerError("handshake sentAt is outside the allowed freshness window");
      }
      const state = this.pruneState(await this.readState(secret));
      if (state.usedHandshakeNonces.some((nonce) => nonce.connectionRevision === connection.revision
        && nonce.producer === connection.producer && nonce.nonce === snapshot.nonce)) {
        throw new LearningPeerError("handshake nonce was already used");
      }
      if (state.usedHandshakeNonces.length >= this.maxHandshakeNonces()) {
        throw new LearningPeerError("handshake nonce quota is exhausted");
      }
      state.usedHandshakeNonces.push({ connectionRevision: connection.revision, producer: connection.producer, nonce: snapshot.nonce, sentAt: snapshot.sentAt });
      this.assertStateQuota(state);
      await this.atomicWriteState(state);
      return this.issueSession(secret);
    });
  }

  async listLessons(input: { session: LearningPeerSession; limit?: number; cursor?: string }): Promise<LessonPage> {
    const secret = await this.resolveSecret();
    this.assertConnectionActive();
    this.assertSession(input.session, secret);
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new LearningPeerError("lesson list limit is invalid");
    const state = await this.materializeLifecycle(secret);
    const cursorIndex = input.cursor ? state.lessons.findIndex((lesson) => lesson.id === input.cursor) : -1;
    if (input.cursor && cursorIndex === -1) throw new LearningPeerError("lesson cursor is invalid");
    const start = input.cursor ? cursorIndex + 1 : 0;
    const items = state.lessons.slice(start, start + limit).map((lesson) => ({ ...lesson, allowedActions: allowedActions(lesson.state) }));
    const nextCursor = start + items.length < state.lessons.length ? items.at(-1)?.id : undefined;
    return { items, nextCursor, backlog: lessonBacklog(state) };
  }

  async getLesson(input: { session: LearningPeerSession; lessonId: string }): Promise<LessonListItem> {
    const secret = await this.resolveSecret();
    this.assertConnectionActive();
    this.assertSession(input.session, secret);
    const lesson = (await this.materializeLifecycle(secret)).lessons.find((item) => item.id === input.lessonId);
    if (!lesson) throw new LearningPeerError("lesson not found");
    return { ...lesson, allowedActions: allowedActions(lesson.state) };
  }

  async decideLesson(input: LessonDecisionRequest & { mac: string }): Promise<LessonDecisionReceipt> {
    const secret = await this.resolveSecret();
    this.assertConnectionActive();
    this.assertSession(input.session, secret);
    if (!validId(input.lessonId) || !validLessonAction(input.action) || !validReason(input.reason)
      || (input.successorLessonId !== undefined && !validId(input.successorLessonId))
      || !constantTimeEqual(input.mac, signLessonDecisionRequest(input, secret))) throw new LearningPeerError("lesson decision authentication failed");
    await this.drainExtractionJobs(secret);
    await mkdir(this.options.dataDir, { recursive: true });
    return this.withLock(async () => {
      this.assertConnectionActive(); this.assertSession(input.session, secret);
      const state = this.pruneState(await this.readState(secret));
      const result = decideLessonState(state, input, this.now().toISOString(), secret);
      if (result.changed) await this.atomicWriteState(result.state);
      return result.receipt;
    });
  }

  async recallPromoted(input: { session: LearningPeerSession; scope: RecallScope; expiresAt?: string }): Promise<PromotedRecallSnapshot> {
    if (!isBoundedCanonicalInput(input)) throw new LearningPeerError("recall request is invalid");
    const snapshot = canonicalSnapshot(input);
    const secret = await this.resolveSecret();
    this.assertConnectionActive();
    this.assertSession(snapshot.session, secret);
    if (!isRecallScope(snapshot.scope) || (snapshot.expiresAt !== undefined && !validDate(snapshot.expiresAt))) {
      throw new LearningPeerError("recall scope or expiry is invalid");
    }
    await this.drainExtractionJobs(secret);
    await mkdir(this.options.dataDir, { recursive: true });
    return this.withLock(async () => {
      this.assertConnectionActive(); this.assertSession(snapshot.session, secret);
      const state = this.pruneState(await this.readState(secret));
      const createdAt = this.now().toISOString();
      const expiresAt = snapshot.expiresAt ?? new Date(this.now().getTime() + (this.options.recallSnapshotTtlMs ?? 60 * 60_000)).toISOString();
      const expiresInMs = Date.parse(expiresAt) - this.now().getTime();
      if (expiresInMs <= 0 || expiresInMs > MAX_RECALL_SNAPSHOT_TTL_MS) {
        throw new LearningPeerError("recall snapshot expiry must be in the bounded future");
      }
      const policyRevision = this.options.recallPolicyRevision ?? this.options.connection.capabilityRevision;
      const result = buildRecallSnapshotState(state, {
        project: this.options.connection.project, scope: snapshot.scope, policyRevision, createdAt, expiresAt,
        maxLessons: this.maxRecallLessons(), maxSnapshots: this.maxRecallSnapshots(), secret
      });
      if (!result.changed) {
        if (canonicalJson(state) !== canonicalJson(await this.readState(secret))) await this.atomicWriteState(state);
        return result.snapshot;
      }
      this.assertAttributionQuota(result.state);
      this.assertStateQuota(result.state);
      await this.atomicWriteState(result.state);
      return result.snapshot;
    });
  }

  async recordRecallUse(input: RecallUseRequest): Promise<RecallUseEcho> {
    if (!isBoundedCanonicalInput(input)) throw new LearningPeerError("recall use authentication failed");
    const snapshot = canonicalSnapshot(input);
    const secret = await this.resolveSecret();
    this.assertConnectionActive(); this.assertSession(snapshot.session, secret);
    if (!validId(snapshot.snapshotId) || !validDigest(snapshot.snapshotDigest) || !validId(snapshot.useId) || !validLessonIdList(snapshot.consultedLessonIds)
      || !constantTimeEqual(snapshot.mac, signRecallUseRequest(snapshot, secret))) throw new LearningPeerError("recall use authentication failed");
    await mkdir(this.options.dataDir, { recursive: true });
    return this.withLock(async () => {
      this.assertConnectionActive(); this.assertSession(snapshot.session, secret);
      const state = this.pruneState(await this.readState(secret));
      const result = recordRecallUseState(state, snapshot, this.now().toISOString(), secret);
      if (!result.changed) return result.echo;
      this.assertAttributionQuota(result.state);
      this.assertStateQuota(result.state);
      await this.atomicWriteState(result.state);
      return result.echo;
    });
  }

  async getRecallAttribution(input: { session: LearningPeerSession; echoId: string }): Promise<RecallAttribution> {
    const secret = await this.resolveSecret();
    this.assertConnectionActive(); this.assertSession(input.session, secret);
    if (!validId(input.echoId)) throw new LearningPeerError("recall attribution id is invalid");
    const state = await this.materializeLifecycle(secret);
    const echo = state.recallUseEchoes.find((item) => item.echoId === input.echoId);
    if (!echo) throw new LearningPeerError("recall attribution not found");
    const snapshot = state.recallSnapshots.find((item) => item.snapshotId === echo.snapshotId && item.snapshotDigest === echo.snapshotDigest);
    if (!snapshot) throw new LearningPeerError("recall attribution snapshot is missing");
    return { ...echo, snapshot, rivalryCapsules: state.rivalryCapsules.filter((item) => item.snapshotId === snapshot.snapshotId && item.snapshotDigest === snapshot.snapshotDigest) };
  }

  async createRivalryCapsule(input: RivalryCapsuleRequest): Promise<RivalryCapsule> {
    if (!isBoundedCanonicalInput(input)) throw new LearningPeerError("rivalry capsule authentication failed");
    const snapshot = canonicalSnapshot(input);
    const secret = await this.resolveSecret();
    this.assertConnectionActive(); this.assertSession(snapshot.session, secret);
    if (!validId(snapshot.experimentId) || !validId(snapshot.controlArmId) || snapshot.experimentId === snapshot.controlArmId
      || !validId(snapshot.snapshotId) || !validDigest(snapshot.snapshotDigest)
      || !constantTimeEqual(snapshot.mac, signRivalryCapsuleRequest(snapshot, secret))) throw new LearningPeerError("rivalry capsule authentication failed");
    await mkdir(this.options.dataDir, { recursive: true });
    return this.withLock(async () => {
      this.assertConnectionActive(); this.assertSession(snapshot.session, secret);
      const state = this.pruneState(await this.readState(secret));
      const result = createRivalryCapsuleState(state, snapshot, this.now().toISOString(), secret);
      if (!result.changed) return result.capsule;
      this.assertAttributionQuota(result.state);
      this.assertStateQuota(result.state);
      await this.atomicWriteState(result.state);
      return result.capsule;
    });
  }

  async ingest(input: IngestRequest): Promise<DeliveryReceipt> {
    if (!isBoundedCanonicalInput(input)) {
      throw new LearningPeerError("ingest authentication failed");
    }
    const snapshot = canonicalSnapshot(input);
    const secret = await this.resolveSecret();
    this.assertConnectionActive();
    this.assertSession(snapshot.session, secret);
    let calculatedDigest: string;
    try {
      calculatedDigest = canonicalBundleDigest(snapshot.bundle);
    } catch {
      throw new LearningPeerError("ingest authentication failed");
    }
    // Authenticate before persisting even a quarantine diagnostic: unauthenticated callers must not
    // be able to consume durable storage by submitting malformed or sensitive payloads.
    if (!constantTimeEqual(snapshot.mac, mac({ sessionId: snapshot.session.sessionId, payloadDigest: calculatedDigest }, secret))) {
      throw new LearningPeerError("ingest authentication failed");
    }
    const historicalValidationError = bundleError(snapshot.bundle, this.options.connection, this.now(), false);
    if (historicalValidationError) {
      await this.quarantine("invalid_bundle", safeBundleId(snapshot.bundle), safeDigest(snapshot.bundle));
      throw new LearningPeerError(historicalValidationError);
    }
    if (!constantTimeEqual(snapshot.bundle.payloadDigest, calculatedDigest)) {
      await this.quarantine("bundle_digest_mismatch", snapshot.bundle.bundleId, calculatedDigest);
      throw new LearningPeerError("bundle payload digest mismatch");
    }

    await mkdir(this.options.dataDir, { recursive: true });
    const committed = await this.withLock(async () => {
      this.assertConnectionActive();
      this.assertSession(snapshot.session, secret);
      const lockedHistoricalValidationError = bundleError(snapshot.bundle, this.options.connection, this.now(), false);
      if (lockedHistoricalValidationError) throw new LearningPeerError(lockedHistoricalValidationError);
      const state = this.pruneState(await this.readState(secret));
      const existing = state.records.find((record) => record.bundleId === snapshot.bundle.bundleId);
      if (existing) {
        if (existing.payloadDigest === calculatedDigest) {
          if (canonicalJson(state) !== canonicalJson(await this.readState(secret))) await this.atomicWriteState(state);
          return { receipt: existing.receipt, extractionPending: state.extractionJobs.some((job) => job.bundleId === existing.bundleId) };
        }
        await this.quarantineLocked("bundle_id_digest_conflict", snapshot.bundle.bundleId, calculatedDigest);
        throw new LearningPeerError("bundle ID is quarantined because it was delivered with a different digest");
      }
      const lockedValidationError = bundleError(snapshot.bundle, this.options.connection, this.now());
      if (lockedValidationError) {
        await this.quarantineLocked("invalid_bundle", snapshot.bundle.bundleId, calculatedDigest);
        throw new LearningPeerError(lockedValidationError);
      }

      const receiptBody: Omit<DeliveryReceipt, "receiptMac"> = {
        schema: DELIVERY_RECEIPT_SCHEMA,
        bundleId: snapshot.bundle.bundleId,
        payloadDigest: calculatedDigest,
        bundleSchema: LEARNING_BUNDLE_SCHEMA,
        consumer: this.options.connection.consumer,
        consumerVersion: this.options.consumerVersion ?? "0.1.0",
        capabilityRevision: this.options.connection.capabilityRevision,
        connectionRevision: this.options.connection.revision,
        trustAnchorId: this.options.connection.trustAnchorId,
        channel: this.options.connection.channel,
        receiptGeneration: 1,
        ingestedAt: this.now().toISOString(),
        storageRecordId: `bundle-${createHash("sha256").update(snapshot.bundle.bundleId).digest("hex").slice(0, 24)}`
      };
      const receipt: DeliveryReceipt = { ...receiptBody, receiptMac: mac(receiptBody, secret) };
      state.records.push({ bundleId: snapshot.bundle.bundleId, payloadDigest: calculatedDigest, bundle: snapshot.bundle, receipt });
      if (this.extractorIsActive()) state.extractionJobs.push({ bundleId: snapshot.bundle.bundleId, state: "pending" });
      this.assertExtractionClaimFitsQuota(state);
      // Receipt durability is the transport boundary. Extraction is a separately durable job so LLM
      // latency/failure cannot delay producer outbox advancement or hold the global write lock.
      await this.atomicWriteState(state);
      return { receipt, extractionPending: this.extractorIsActive() };
    });
    if (committed.extractionPending) this.scheduleExtraction(secret);
    return committed.receipt;
  }

  private scheduleExtraction(secret: string): void {
    setImmediate(() => {
      void this.pumpExtractionJobs(secret).catch(() => undefined);
    });
  }

  private pumpExtractionJobs(secret: string): Promise<void> {
    if (this.extractionPump) return this.extractionPump;
    const pump = this.processExtractionQueue(secret).finally(() => {
      if (this.extractionPump === pump) this.extractionPump = undefined;
    });
    this.extractionPump = pump;
    return pump;
  }

  private async processExtractionQueue(secret: string): Promise<void> {
    if (!this.extractorIsActive()) return;
    for (;;) {
      const state = this.pruneState(await this.readState(secret));
      const capacity = this.maxConcurrentExtractions() - this.extractorInvocations.size;
      if (capacity > 0) {
        const eligible = state.extractionJobs.filter((job) => !this.extractionRuns.has(job.bundleId)
          && (job.state === "pending" || this.now().getTime() - Date.parse(job.startedAt) > this.extractionLeaseMs()))
          .slice(0, capacity);
        for (const job of eligible) void this.runExtractionJob(job.bundleId, secret);
      }
      const active = [...this.extractionRuns.values()];
      if (active.length === 0) return;
      await Promise.race(active);
    }
  }

  private runExtractionJob(bundleId: string, secret: string): Promise<void> {
    const existing = this.extractionRuns.get(bundleId);
    if (existing) return existing;
    const running = this.processExtractionJob(bundleId, secret).finally(() => {
      if (this.extractionRuns.get(bundleId) === running) this.extractionRuns.delete(bundleId);
    });
    this.extractionRuns.set(bundleId, running);
    return running;
  }

  private async drainExtractionJobs(secret: string): Promise<void> {
    if (!this.extractorIsActive()) return;
    const active = [...this.extractionRuns.values()];
    if (active.length > 0) {
      await Promise.race(active);
      return;
    }
    if (this.extractorInvocations.size >= this.maxConcurrentExtractions()) return;
    const state = this.pruneState(await this.readState(secret));
    const next = state.extractionJobs.find((job) => job.state === "pending"
      || this.now().getTime() - Date.parse(job.startedAt) > this.extractionLeaseMs());
    if (!next) return;
    const run = this.runExtractionJob(next.bundleId, secret);
    this.scheduleExtraction(secret);
    await run;
  }

  private async processExtractionJob(bundleId: string, secret: string): Promise<void> {
    if (!this.extractorIsActive()) return;
    const claimId = randomUUID();
    const bundle = await this.withLock(async () => {
      const state = this.pruneState(await this.readState(secret));
      const index = state.extractionJobs.findIndex((job) => job.bundleId === bundleId);
      if (index < 0) return undefined;
      const job = state.extractionJobs[index]!;
      if (job.state === "running" && this.now().getTime() - Date.parse(job.startedAt) <= this.extractionLeaseMs()) return undefined;
      const record = state.records.find((item) => item.bundleId === bundleId);
      if (!record) {
        state.extractionJobs.splice(index, 1);
        await this.atomicWriteState(state);
        return undefined;
      }
      state.extractionJobs[index] = { bundleId, state: "running", claimId, startedAt: this.now().toISOString() };
      if (!this.stateFitsQuota(state)) {
        await this.atomicWriteState(this.extractionQuotaFailure(state, index, bundleId));
        return undefined;
      }
      await this.atomicWriteState(state);
      return record.bundle;
    });
    if (!bundle) return;

    const extraction = await this.extractLessons(bundle, secret);
    const shouldQuarantine = await this.withLock(async () => {
      const claimed = this.pruneState(await this.readState(secret));
      const index = claimed.extractionJobs.findIndex((job) => job.bundleId === bundleId
        && job.state === "running" && job.claimId === claimId);
      if (index < 0) return false;
      const completed = structuredClone(claimed);
      if (extraction.ok) {
        const packetKeys = extraction.lessons.map((lesson) => lesson.dedupKey);
        if (new Set(packetKeys).size !== packetKeys.length) {
          completed.extractionFailures.push({ bundleId, reason: "extractor returned duplicate exact claim candidates", at: this.now().toISOString() });
        } else for (const lesson of extraction.lessons) {
          // Exact claim identity only. Reworded claims remain distinct so contradictions can be reviewed.
          const duplicate = completed.lessons.some((existingLesson) => existingLesson.dedupKey === lesson.dedupKey
            && ["validating", "promoted"].includes(existingLesson.state));
          if (!duplicate) completed.lessons.push(lesson);
        }
      } else {
        completed.extractionFailures.push({ bundleId, reason: extraction.reason, at: this.now().toISOString() });
      }
      completed.extractionJobs.splice(index, 1);
      if (this.stateFitsQuota(completed)) {
        await this.atomicWriteState(completed);
        return extraction.ok === false && extraction.quarantine === true;
      }

      // A derived result must never turn a receipt-backed job into a perpetual lease/retry loop.
      // Drop the oversized result, terminally remove the claim, and retain the newest bounded failure.
      await this.atomicWriteState(this.extractionQuotaFailure(claimed, index, bundleId));
      return false;
    });
    if (shouldQuarantine) {
      await this.quarantine("unknown_lesson_candidate_schema", bundleId, canonicalBundleDigest(bundle)).catch(() => undefined);
    }
  }

  private async extractLessons(bundle: LearningEvidenceBundle, secret: string): Promise<{ ok: true; lessons: PersistedLesson[] } | { ok: false; reason: string; quarantine?: boolean }> {
    if (!this.extractorIsActive()) return { ok: true, lessons: [] };
    // Deliberately construct rather than spread: the extractor can never see raw packets, digests, cost,
    // or retention metadata outside this bounded safe evidence contract.
    const packet: BundleExtractionPacket = {
      bundleId: bundle.bundleId, project: bundle.project, terminal: bundle.terminal,
      observations: bundle.observations.map(({ id, kind, text }) => ({ id, kind, text })),
      counterevidence: bundle.counterevidence.map(({ id, kind, text }) => ({ id, kind, text }))
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new LearningPeerError("extractor timed out"));
        }, this.extractorTimeoutMs());
      });
      const invocation = Promise.resolve().then(() => this.options.extractor!(packet, controller.signal));
      this.extractorInvocations.add(invocation);
      void invocation.finally(() => {
        if (this.extractorInvocations.delete(invocation)) this.scheduleExtraction(secret);
      }).catch(() => undefined);
      const result = await Promise.race([invocation, timeout]);
      if (!isLessonExtraction(result, packet)) {
        const schema = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>).schema : undefined;
        return { ok: false, reason: "extractor returned invalid or ungrounded lesson candidates", quarantine: typeof schema === "string" && schema !== LESSON_CANDIDATE_SCHEMA };
      }
      const at = this.now().toISOString();
      const deadline = new Date(this.now().getTime() + (this.options.validationDeadlineMs ?? 7 * 24 * 60 * 60_000)).toISOString();
      return {
        ok: true,
        lessons: result.candidates.map((candidate) => ({
          ...candidate,
          id: `lesson-${createHash("sha256").update(`${bundle.bundleId}\0${candidate.claim}`).digest("hex").slice(0, 24)}`,
          bundleId: bundle.bundleId, project: bundle.project, state: "proposed", extractorVersion: this.options.extractorVersion ?? "bundle-only-v1",
          extractedAt: at, validationDeadline: deadline, dedupKey: createHash("sha256").update(`${bundle.project}\0${candidate.claim}`).digest("hex"),
          lineageMac: mac(lessonLineageBody({ bundleId: bundle.bundleId, project: bundle.project, supportingEvidenceIds: candidate.supportingEvidenceIds, counterevidenceIds: candidate.counterevidenceIds, ...(candidate.allowedRecallScopes === undefined ? {} : { allowedRecallScopes: candidate.allowedRecallScopes }) }), secret)
        }))
      };
    } catch {
      return { ok: false, reason: timedOut ? "extractor timed out" : "extractor failed" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private extractorIsActive(): boolean {
    const benchmark = this.options.extractorBenchmark;
    return !!this.options.extractor && this.options.extractorVersion === this.options.connection.capabilityRevision
      && !!benchmark && [benchmark.claimSupportPrecision, benchmark.usefulLessonRecall, benchmark.unsupportedClaimRejection]
        .every((score) => Number.isFinite(score) && score >= MIN_BENCHMARK_SCORE && score <= 1);
  }

  private issueSession(secret: string): LearningPeerSession {
    const connection = this.options.connection;
    const session: Omit<LearningPeerSession, "sessionMac"> = {
      schema: "memory-manager.peer-session/v1", connectionRevision: connection.revision, producer: connection.producer,
      consumer: connection.consumer, project: connection.project, channel: connection.channel,
      trustAnchorId: connection.trustAnchorId, capabilityRevision: connection.capabilityRevision,
      bundleSchema: LEARNING_BUNDLE_SCHEMA, receiptSchema: DELIVERY_RECEIPT_SCHEMA,
      issuedAt: this.now().toISOString(), expiresAt: connection.expiresAt, sessionId: randomUUID()
    };
    return { ...session, sessionMac: mac(session, secret) };
  }

  private async resolveSecret(): Promise<string> {
    const secret = await this.options.resolveSecret(this.options.connection.secretRef);
    if (typeof secret !== "string" || secret.length < 16) throw new LearningPeerError("connection secret resolution failed");
    return secret;
  }

  private assertConnectionActive(): void {
    const now = this.now().getTime();
    const connection = this.options.connection;
    if (connection.revokedAt && now >= Date.parse(connection.revokedAt)) throw new LearningPeerError("connection is revoked");
    if (now < Date.parse(connection.activeAt) || now >= Date.parse(connection.expiresAt)) throw new LearningPeerError("connection is inactive or expired");
  }

  private assertSession(session: LearningPeerSession, secret: string): void {
    if (!isSession(session) || !constantTimeEqual(session.sessionMac, mac(without(session, "sessionMac"), secret))) {
      throw new LearningPeerError("session authentication failed");
    }
    const connection = this.options.connection;
    if (session.connectionRevision !== connection.revision || session.producer !== connection.producer || session.consumer !== connection.consumer
      || session.project !== connection.project || session.channel !== connection.channel || session.trustAnchorId !== connection.trustAnchorId
      || session.capabilityRevision !== connection.capabilityRevision || session.bundleSchema !== LEARNING_BUNDLE_SCHEMA
      || session.receiptSchema !== DELIVERY_RECEIPT_SCHEMA || this.now().getTime() >= Date.parse(session.expiresAt)) {
      throw new LearningPeerError("session is not bound to the active connection");
    }
  }

  private async materializeLifecycle(secret: string): Promise<PersistedState> {
    await this.drainExtractionJobs(secret);
    await mkdir(this.options.dataDir, { recursive: true });
    return this.withLock(async () => {
      const state = await this.readState(secret);
      const materialized = this.pruneState(state);
      if (canonicalJson(materialized) !== canonicalJson(state)) await this.atomicWriteState(materialized);
      return materialized;
    });
  }

  private pruneState(state: PersistedState): PersistedState {
    return prunePersistedState(state, this.now(), this.handshakeSkewMs(), this.attributionRetentionMs());
  }

  private assertStateQuota(state: PersistedState): void {
    assertPersistedStateQuota(state, this.maxRecords(), this.maxStateBytes());
  }

  private stateFitsQuota(state: PersistedState): boolean {
    return stateFitsQuota(state, this.maxRecords(), this.maxStateBytes());
  }

  private assertExtractionClaimFitsQuota(state: PersistedState): void {
    assertStateExtractionClaimFitsQuota(state, this.maxRecords(), this.maxStateBytes());
  }

  private extractionQuotaFailure(state: PersistedState, jobIndex: number, bundleId: string): PersistedState {
    return buildExtractionQuotaFailure(state, jobIndex, bundleId, this.now().toISOString(), this.maxRecords(), this.maxStateBytes());
  }

  private assertAttributionQuota(state: PersistedState): void {
    assertStateAttributionQuota(state, this.maxAttributionRecords(), this.maxAttributionBytes());
  }

  private maxRecords(): number { return this.options.maxRecords ?? DEFAULT_MAX_RECORDS; }
  private maxStateBytes(): number { return this.options.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES; }
  private handshakeSkewMs(): number { return this.options.handshakeSkewMs ?? DEFAULT_HANDSHAKE_SKEW_MS; }
  private maxHandshakeNonces(): number { return this.options.maxHandshakeNonces ?? DEFAULT_MAX_HANDSHAKE_NONCES; }
  private maxQuarantineRecords(): number { return this.options.maxQuarantineRecords ?? DEFAULT_MAX_QUARANTINE_RECORDS; }
  private maxQuarantineBytes(): number { return this.options.maxQuarantineBytes ?? DEFAULT_MAX_QUARANTINE_BYTES; }
  private quarantineRetentionMs(): number { return this.options.quarantineRetentionMs ?? DEFAULT_QUARANTINE_RETENTION_MS; }
  private maxRecallLessons(): number { return this.options.maxRecallLessons ?? DEFAULT_MAX_RECALL_LESSONS; }
  private maxRecallSnapshots(): number { return this.options.maxRecallSnapshots ?? DEFAULT_MAX_RECALL_SNAPSHOTS; }
  private maxAttributionRecords(): number { return this.options.maxAttributionRecords ?? DEFAULT_MAX_ATTRIBUTION_RECORDS; }
  private maxAttributionBytes(): number {
    return this.options.maxAttributionBytes
      ?? Math.min(DEFAULT_MAX_ATTRIBUTION_BYTES, Math.floor(this.maxStateBytes() / 2));
  }
  private attributionRetentionMs(): number { return this.options.attributionRetentionMs ?? DEFAULT_ATTRIBUTION_RETENTION_MS; }
  private extractionLeaseMs(): number { return this.options.extractionLeaseMs ?? DEFAULT_EXTRACTION_LEASE_MS; }
  private extractorTimeoutMs(): number { return this.options.extractorTimeoutMs ?? DEFAULT_EXTRACTION_TIMEOUT_MS; }
  private maxConcurrentExtractions(): number { return this.options.maxConcurrentExtractions ?? DEFAULT_MAX_CONCURRENT_EXTRACTIONS; }

  private async readState(secret: string): Promise<PersistedState> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.statePath, "utf8"));
      const state = decodePersistedState(raw, this.options.connection, secret);
      if (state) return state;
      throw new LearningPeerError("learning peer state is invalid or tampered");
    } catch (error: any) {
      if (error?.code === "ENOENT") return emptyPersistedState();
      if (error instanceof LearningPeerError) throw error;
      throw new LearningPeerError("learning peer state cannot be read safely");
    }
  }

  private async atomicWriteState(state: PersistedState): Promise<void> {
    const temp = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temp, "w");
      try { await handle.writeFile(canonicalJson(state), "utf8"); await handle.sync(); } finally { await handle.close(); }
      await rename(temp, this.statePath);
      await this.fsyncDir(dirname(this.statePath));
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 35_000;
    for (;;) {
      try {
        await mkdir(this.lockPath);
        const metaPath = join(this.lockPath, "meta.json");
        const identity = JSON.stringify({ pid: process.pid, createdAt: this.now().toISOString() });
        try { await writeFile(metaPath, identity, "utf8"); return await fn(); }
        finally {
          try { if (await readFile(metaPath, "utf8") === identity) await rm(this.lockPath, { recursive: true, force: true }); }
          catch { /* a stolen or partial lock is not owned by this caller */ }
        }
      } catch (error: any) {
        if (error?.code !== "EEXIST") throw error;
        if (await this.stealStaleLock()) continue;
        if (Date.now() >= deadline) throw new LearningPeerError("timed out waiting for learning peer ingest lock");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  private async stealStaleLock(): Promise<boolean> {
    try {
      if (Date.now() - (await stat(this.lockPath)).mtimeMs <= 30_000) return false;
      const metadata = JSON.parse(await readFile(join(this.lockPath, "meta.json"), "utf8")) as { pid?: unknown };
      if (!Number.isSafeInteger(metadata.pid) || (metadata.pid as number) <= 0 || processIsAlive(metadata.pid)) return false;
      const stale = `${this.lockPath}.stale-${process.pid}-${randomUUID()}`;
      await rename(this.lockPath, stale); await rm(stale, { recursive: true, force: true });
      return true;
    } catch { return false; }
  }

  private async fsyncDir(path: string): Promise<void> {
    try {
      const handle = await open(path, "r");
      try { await handle.sync(); } finally { await handle.close(); }
    } catch (error: any) {
      if (!["EISDIR", "EINVAL", "ENOTSUP", "EPERM"].includes(error?.code)) throw error;
    }
  }

  private async quarantine(reason: string, bundleId: string, digest: string): Promise<void> {
    await mkdir(this.options.dataDir, { recursive: true });
    return this.withLock(() => this.quarantineLocked(reason, bundleId, digest));
  }

  private async quarantineLocked(reason: string, bundleId: string, digest: string): Promise<void> {
    const state = this.pruneQuarantine(await this.readQuarantine());
    const record: QuarantineRecord = { reason, bundleId, digest, quarantinedAt: this.now().toISOString() };
    const candidate: QuarantineState = { version: 1, records: [...state.records, record] };
    // Quarantine is diagnostic-only. Once its retained quota is full, reject without extending it.
    if (candidate.records.length > this.maxQuarantineRecords() || Buffer.byteLength(canonicalJson(candidate), "utf8") > this.maxQuarantineBytes()) return;
    await this.atomicWrite(this.quarantinePath, canonicalJson(candidate));
  }

  private pruneQuarantine(state: QuarantineState): QuarantineState {
    const cutoff = this.now().getTime() - this.quarantineRetentionMs();
    return { version: 1, records: state.records.filter((record) => Date.parse(record.quarantinedAt) >= cutoff) };
  }

  private async readQuarantine(): Promise<QuarantineState> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.quarantinePath, "utf8"));
      if (!isQuarantineState(raw)) throw new LearningPeerError("learning peer quarantine state is invalid");
      return raw;
    } catch (error: any) {
      if (error?.code === "ENOENT") return { version: 1, records: [] };
      if (error instanceof LearningPeerError) throw error;
      throw new LearningPeerError("learning peer quarantine state cannot be read safely");
    }
  }

  private async atomicWrite(path: string, contents: string): Promise<void> {
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temp, "w");
      try { await handle.writeFile(contents, "utf8"); await handle.sync(); } finally { await handle.close(); }
      await rename(temp, path);
      await this.fsyncDir(dirname(path));
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function processIsAlive(value: unknown): boolean {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) return false;
  try {
    process.kill(value as number, 0);
    return true;
  } catch (error: any) {
    return error?.code !== "ESRCH";
  }
}

function positiveInteger(value: number | undefined, fallback: number): boolean {
  const effective = value ?? fallback;
  return Number.isSafeInteger(effective) && effective > 0;
}

function boundedPositiveInteger(value: number | undefined, fallback: number, maximum: number): boolean {
  const effective = value ?? fallback;
  return Number.isSafeInteger(effective) && effective > 0 && effective <= maximum;
}

function isQuarantineState(value: unknown): value is QuarantineState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return exactKeys(state, ["version", "records"]) && state.version === 1 && Array.isArray(state.records)
    && state.records.every((record) => !!record && typeof record === "object" && !Array.isArray(record)
      && exactKeys(record as Record<string, unknown>, ["reason", "bundleId", "digest", "quarantinedAt"])
      && typeof (record as Record<string, unknown>).reason === "string" && ((record as Record<string, unknown>).reason as string).length > 0
      && validId((record as Record<string, unknown>).bundleId) && (validDigest((record as Record<string, unknown>).digest) || (record as Record<string, unknown>).digest === "unknown")
      && validDate((record as Record<string, unknown>).quarantinedAt));
}
