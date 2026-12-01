import {
  LESSON_DECISION_RECEIPT_SCHEMA,
  LESSON_STATES,
  PROMOTED_RECALL_SNAPSHOT_SCHEMA,
  RECALL_USE_ECHO_SCHEMA,
  RIVALRY_CAPSULE_SCHEMA,
  LearningPeerError,
  bundleError,
  canonicalBundleDigest,
  canonicalJson,
  constantTimeEqual,
  decisionIdentity,
  exactKeys,
  isReceiptShape,
  isLessonCandidate,
  isRecallSnapshot,
  isRecallUseEcho,
  isRivalryCapsule,
  lessonLineageBody,
  mac,
  recallScopeAllows,
  recallScopeBody,
  recallSnapshotDigest,
  recallSnapshotIdentity,
  recallUseEchoIdentity,
  rivalryCapsuleIdentity,
  validBundleId,
  validDate,
  validDigest,
  validId,
  validHandshakeNonce,
  validLessonAction,
  validReason,
  verifyDeliveryReceipt,
  without,
  type DeliveryReceipt,
  type LearningEvidenceBundle,
  type LearningPeerConnection,
  type LessonAction,
  type LessonDecisionRequest,
  type LessonDecisionReceipt,
  type LessonState,
  type PersistedLesson,
  type PromotedRecallSnapshot,
  type RecallLessonLineage,
  type RecallScope,
  type RecallUseRequest,
  type RecallUseEcho,
  type RivalryCapsule,
  type RivalryCapsuleRequest
} from "./learning-peer-wire.js";

export const STATE_VERSION = 6;

export type StoredRecord = { bundleId: string; payloadDigest: string; bundle: LearningEvidenceBundle; receipt: DeliveryReceipt };
export type UsedHandshakeNonce = { connectionRevision: string; producer: string; nonce: string; sentAt: string };
export type ExtractionFailure = { bundleId: string; reason: string; at: string };
export type ExtractionJob =
  | { bundleId: string; state: "pending" }
  | { bundleId: string; state: "running"; claimId: string; startedAt: string };
export type LegacyPersistedState = { version: 2; records: StoredRecord[]; usedHandshakeNonces: UsedHandshakeNonce[] };
export type Version3Lesson = Omit<PersistedLesson, "lineageMac" | "allowedRecallScopes">;
export type Version3State = Omit<PersistedState, "version" | "lessons" | "decisionReceipts" | "recallSnapshots" | "recallUseEchoes" | "rivalryCapsules" | "extractionJobs"> & { version: 3; lessons: Version3Lesson[]; decisionReceipts: [] };
export type Version5State = Omit<PersistedState, "version" | "extractionJobs"> & { version: 5 };
export type Version4State = Omit<Version5State, "version" | "recallSnapshots" | "recallUseEchoes" | "rivalryCapsules"> & { version: 4 };
export type PersistedState = {
  version: typeof STATE_VERSION;
  records: StoredRecord[];
  usedHandshakeNonces: UsedHandshakeNonce[];
  lessons: PersistedLesson[];
  decisionReceipts: LessonDecisionReceipt[];
  extractionFailures: ExtractionFailure[];
  extractionJobs: ExtractionJob[];
  recallSnapshots: PromotedRecallSnapshot[];
  recallUseEchoes: RecallUseEcho[];
  rivalryCapsules: RivalryCapsule[];
};
export type QuarantineRecord = { reason: string; bundleId: string; digest: string; quarantinedAt: string };
export type QuarantineState = { version: 1; records: QuarantineRecord[] };


export function isStoredRecord(value: unknown, connection: LearningPeerConnection, secret: string): value is StoredRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!exactKeys(record, ["bundleId", "payloadDigest", "bundle", "receipt"]) || !validId(record.bundleId) || !validDigest(record.payloadDigest)) return false;
  const bundle = record.bundle as LearningEvidenceBundle;
  const receipt = record.receipt as DeliveryReceipt;
  // Durable records are authenticated by their receipt and retain their historical bundle contract.
  // New ingest uses terminal-lineage validation; old signed records may predate that requirement.
  return bundleError(bundle, connection, new Date(0), false) === undefined && bundle.bundleId === record.bundleId && bundle.payloadDigest === record.payloadDigest
    && canonicalBundleDigest(bundle) === record.payloadDigest && isReceiptShape(receipt) && receipt.bundleId === record.bundleId && receipt.payloadDigest === record.payloadDigest
    && receipt.consumer === connection.consumer && receipt.capabilityRevision === connection.capabilityRevision && receipt.connectionRevision === connection.revision
    && receipt.trustAnchorId === connection.trustAnchorId && receipt.channel === connection.channel && verifyDeliveryReceipt(receipt, secret);
}

export function isLegacyState(value: unknown, connection: LearningPeerConnection, secret: string): value is LegacyPersistedState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return exactKeys(state, ["version", "records", "usedHandshakeNonces"]) && state.version === 2 && Array.isArray(state.records)
    && new Set(state.records.map((record) => record && typeof record === "object" && !Array.isArray(record) ? (record as Record<string, unknown>).bundleId : undefined)).size === state.records.length
    && state.records.every((record) => isStoredRecord(record, connection, secret)) && Array.isArray(state.usedHandshakeNonces)
    && state.usedHandshakeNonces.every((nonce) => !!nonce && typeof nonce === "object" && !Array.isArray(nonce) && exactKeys(nonce as Record<string, unknown>, ["connectionRevision", "producer", "nonce", "sentAt"])
      && validId((nonce as Record<string, unknown>).connectionRevision) && validId((nonce as Record<string, unknown>).producer) && validHandshakeNonce((nonce as Record<string, unknown>).nonce) && validDate((nonce as Record<string, unknown>).sentAt));
}

export function isVersion3State(value: unknown, connection: LearningPeerConnection, secret: string): value is Version3State {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  const records = state.records as unknown[];
  const lessons = state.lessons as unknown[];
  return exactKeys(state, ["version", "records", "usedHandshakeNonces", "lessons", "decisionReceipts", "extractionFailures"]) && state.version === 3 && Array.isArray(records)
    && new Set(records.map((record) => record && typeof record === "object" && !Array.isArray(record) ? (record as Record<string, unknown>).bundleId : undefined)).size === records.length
    && records.every((record) => isStoredRecord(record, connection, secret)) && Array.isArray(state.usedHandshakeNonces)
    && state.usedHandshakeNonces.every((nonce) => !!nonce && typeof nonce === "object" && !Array.isArray(nonce) && exactKeys(nonce as Record<string, unknown>, ["connectionRevision", "producer", "nonce", "sentAt"])
      && validId((nonce as Record<string, unknown>).connectionRevision) && validId((nonce as Record<string, unknown>).producer) && validHandshakeNonce((nonce as Record<string, unknown>).nonce) && validDate((nonce as Record<string, unknown>).sentAt))
    // v3 receipt MACs were session-bound but omitted sessionId, so they cannot be re-verified safely.
    // Preserve no receipt by migration; any v3 state containing one is rejected fail-closed.
    && Array.isArray(state.decisionReceipts) && state.decisionReceipts.length === 0
    && Array.isArray(lessons) && lessons.every((lesson) => isVersion3Lesson(lesson, records.find((record) => (record as StoredRecord).bundleId === (lesson as Version3Lesson).bundleId) as StoredRecord | undefined, connection, secret))
    && new Set(lessons.map((lesson) => (lesson as Version3Lesson).id)).size === lessons.length
    && lessons.every((lesson) => {
      const current = lesson as Version3Lesson;
      return current.supersedes === undefined || lessons.some((target) => (target as Version3Lesson).id === current.supersedes && (target as Version3Lesson).state === "superseded");
    })
    && Array.isArray(state.extractionFailures) && state.extractionFailures.every(isExtractionFailure);
}

export function isVersion4State(value: unknown, connection: LearningPeerConnection, secret: string): value is Version4State {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return exactKeys(state, ["version", "records", "usedHandshakeNonces", "lessons", "decisionReceipts", "extractionFailures"]) && state.version === 4
    && isState({ ...state, version: STATE_VERSION, extractionJobs: [], recallSnapshots: [], recallUseEchoes: [], rivalryCapsules: [] }, connection, secret);
}

export function isVersion5State(value: unknown, connection: LearningPeerConnection, secret: string): value is Version5State {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return exactKeys(state, ["version", "records", "usedHandshakeNonces", "lessons", "decisionReceipts", "extractionFailures", "recallSnapshots", "recallUseEchoes", "rivalryCapsules"])
    && state.version === 5 && isState({ ...state, version: STATE_VERSION, extractionJobs: [] }, connection, secret);
}

export function isState(value: unknown, connection: LearningPeerConnection, secret: string): value is PersistedState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  const records = state.records as unknown[];
  const lessons = state.lessons as unknown[];
  return exactKeys(state, ["version", "records", "usedHandshakeNonces", "lessons", "decisionReceipts", "extractionFailures", "extractionJobs", "recallSnapshots", "recallUseEchoes", "rivalryCapsules"]) && state.version === STATE_VERSION && Array.isArray(records)
    && new Set(records.map((record) => record && typeof record === "object" && !Array.isArray(record)
      ? (record as Record<string, unknown>).bundleId : undefined)).size === records.length
    && records.every((record) => isStoredRecord(record, connection, secret)) && Array.isArray(state.usedHandshakeNonces)
    && state.usedHandshakeNonces.every((nonce) => !!nonce && typeof nonce === "object" && !Array.isArray(nonce) && exactKeys(nonce as Record<string, unknown>, ["connectionRevision", "producer", "nonce", "sentAt"])
      && validId((nonce as Record<string, unknown>).connectionRevision) && validId((nonce as Record<string, unknown>).producer) && validHandshakeNonce((nonce as Record<string, unknown>).nonce) && validDate((nonce as Record<string, unknown>).sentAt))
    && Array.isArray(lessons) && lessons.every((lesson) => isPersistedLesson(lesson, records.find((record) => (record as StoredRecord).bundleId === (lesson as PersistedLesson).bundleId) as StoredRecord | undefined, connection, secret))
    && new Set(lessons.map((lesson) => (lesson as PersistedLesson).id)).size === lessons.length
    && lessons.every((lesson) => {
      const current = lesson as PersistedLesson;
      return current.supersedes === undefined || lessons.some((target) => (target as PersistedLesson).id === current.supersedes && (target as PersistedLesson).state === "superseded");
    })
    && Array.isArray(state.decisionReceipts) && state.decisionReceipts.every((receipt) => isDecisionReceipt(receipt, secret))
    && Array.isArray(state.extractionFailures) && state.extractionFailures.every(isExtractionFailure)
    && Array.isArray(state.extractionJobs) && state.extractionJobs.every((job) => isExtractionJob(job, records))
    && new Set(state.extractionJobs.map((job) => (job as ExtractionJob).bundleId)).size === state.extractionJobs.length
    && Array.isArray(state.recallSnapshots) && state.recallSnapshots.every((snapshot) => isRecallSnapshot(snapshot, connection, secret))
    && new Set(state.recallSnapshots.map((snapshot) => (snapshot as PromotedRecallSnapshot).snapshotId)).size === state.recallSnapshots.length
    && Array.isArray(state.recallUseEchoes) && state.recallUseEchoes.every((echo) => isRecallUseEcho(echo, state.recallSnapshots as PromotedRecallSnapshot[], secret))
    && new Set(state.recallUseEchoes.map((echo) => (echo as RecallUseEcho).echoId)).size === state.recallUseEchoes.length
    && Array.isArray(state.rivalryCapsules) && state.rivalryCapsules.every((capsule) => isRivalryCapsule(capsule, state.recallSnapshots as PromotedRecallSnapshot[], secret))
    && new Set(state.rivalryCapsules.map((capsule) => (capsule as RivalryCapsule).capsuleId)).size === state.rivalryCapsules.length;
}

export function isExtractionFailure(failure: unknown): failure is ExtractionFailure {
  return !!failure && typeof failure === "object" && !Array.isArray(failure)
    && exactKeys(failure as Record<string, unknown>, ["bundleId", "reason", "at"]) && validBundleId((failure as Record<string, unknown>).bundleId)
    && typeof (failure as Record<string, unknown>).reason === "string" && validDate((failure as Record<string, unknown>).at);
}

export function isExtractionJob(job: unknown, records: unknown[]): job is ExtractionJob {
  if (!job || typeof job !== "object" || Array.isArray(job)) return false;
  const value = job as Record<string, unknown>;
  const validBundle = validBundleId(value.bundleId)
    && records.some((record) => (record as StoredRecord).bundleId === value.bundleId);
  if (value.state === "pending") return exactKeys(value, ["bundleId", "state"]) && validBundle;
  return value.state === "running" && exactKeys(value, ["bundleId", "state", "claimId", "startedAt"])
    && validBundle && validId(value.claimId) && validDate(value.startedAt);
}

export function validLessonState(value: unknown): value is LessonState { return (LESSON_STATES as readonly string[]).includes(String(value)); }

export function isVersion3Lesson(value: unknown, record: StoredRecord | undefined, connection: LearningPeerConnection, secret: string): value is Version3Lesson {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const lesson = value as Record<string, unknown>;
  if (lesson.allowedRecallScopes !== undefined) return false;
  return isPersistedLesson({ ...lesson, lineageMac: mac(lessonLineageBody(lesson as unknown as PersistedLesson), secret) }, record, connection, secret);
}

export function isPersistedLesson(value: unknown, record: StoredRecord | undefined, connection: LearningPeerConnection, secret: string): value is PersistedLesson {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const lesson = raw as unknown as PersistedLesson;
  const keys = ["claim", "confidence", "causalStrength", "supportingEvidenceIds", "counterevidenceIds", "id", "bundleId", "project", "state", "extractorVersion", "extractedAt", "validationDeadline", "dedupKey", "lineageMac"];
  if (raw.allowedRecallScopes !== undefined) keys.push("allowedRecallScopes");
  if (raw.supersedes !== undefined) keys.push("supersedes");
  if (raw.tombstone !== undefined) keys.push("tombstone");
  const sourceIds = new Set(record ? [...record.bundle.observations, ...record.bundle.counterevidence].map((evidence) => evidence.id) : []);
  const storedIds = new Set([...(raw.supportingEvidenceIds as string[] ?? []), ...(raw.counterevidenceIds as string[] ?? [])]);
  const candidate: Record<string, unknown> = { claim: raw.claim, confidence: raw.confidence, causalStrength: raw.causalStrength, supportingEvidenceIds: raw.supportingEvidenceIds, counterevidenceIds: raw.counterevidenceIds, ...(raw.allowedRecallScopes === undefined ? {} : { allowedRecallScopes: raw.allowedRecallScopes }) };
  // An unsupported lesson retains its already-validated lineage after the source bundle expires; every
  // live lesson must still ground directly in its retained immutable bundle.
  const groundingIds = record ? sourceIds : lesson.state === "unsupported" ? storedIds : sourceIds;
  const lineage = lessonLineageBody(lesson);
  return exactKeys(raw, keys) && isLessonCandidate(candidate, groundingIds) && validId(lesson.id) && validBundleId(lesson.bundleId)
    && lesson.project === connection.project && validLessonState(lesson.state) && validId(lesson.extractorVersion)
    && validDate(lesson.extractedAt) && validDate(lesson.validationDeadline) && validDigest(lesson.dedupKey) && validDigest(lesson.lineageMac)
    && constantTimeEqual(lesson.lineageMac, mac(lineage, secret))
    && new Set(lesson.supportingEvidenceIds).size === lesson.supportingEvidenceIds.length && new Set(lesson.counterevidenceIds).size === lesson.counterevidenceIds.length
    && lesson.supportingEvidenceIds.every(validId) && lesson.counterevidenceIds.every(validId)
    && (!!record || lesson.state === "unsupported") && (record ? record.bundle.project === lesson.project : true)
    && (lesson.supersedes === undefined || validId(lesson.supersedes))
    && (lesson.tombstone === undefined || (!!lesson.tombstone && typeof lesson.tombstone === "object" && !Array.isArray(lesson.tombstone)
      && exactKeys(lesson.tombstone as Record<string, unknown>, ["action", "at", "reason"]) && validLessonAction((lesson.tombstone as Record<string, unknown>).action)
      && validDate((lesson.tombstone as Record<string, unknown>).at) && validReason((lesson.tombstone as Record<string, unknown>).reason)));
}

export function isDecisionReceipt(value: unknown, secret: string): value is LessonDecisionReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  const keys = receipt.successorLessonId === undefined
    ? ["schema", "lessonId", "action", "state", "decisionId", "decidedAt", "reason", "receiptMac"]
    : ["schema", "lessonId", "action", "state", "decisionId", "decidedAt", "reason", "successorLessonId", "receiptMac"];
  return exactKeys(receipt, keys) && receipt.schema === LESSON_DECISION_RECEIPT_SCHEMA && validId(receipt.lessonId) && validLessonAction(receipt.action) && validLessonState(receipt.state)
    && validId(receipt.decisionId) && validDate(receipt.decidedAt) && validReason(receipt.reason) && (receipt.successorLessonId === undefined || validId(receipt.successorLessonId))
    && validDigest(receipt.receiptMac) && constantTimeEqual(receipt.receiptMac, mac(without(receipt as LessonDecisionReceipt, "receiptMac"), secret));
}

export function allowedActions(state: LessonState): LessonAction[] {
  return ({ proposed: ["begin_validation", "reject", "forget"], validating: ["promote", "reject", "forget"], promoted: ["supersede", "expire", "forget", "mark_unsupported"], rejected: [], superseded: [], expired: [], forgotten: [], unsupported: ["forget"] } as Record<LessonState, LessonAction[]>)[state];
}

export function decisionState(state: LessonState, action: LessonAction): LessonState | undefined {
  return ({ proposed: { begin_validation: "validating", reject: "rejected", forget: "forgotten" }, validating: { promote: "promoted", reject: "rejected", forget: "forgotten" }, promoted: { supersede: "superseded", expire: "expired", forget: "forgotten", mark_unsupported: "unsupported" }, unsupported: { forget: "forgotten" } } as Partial<Record<LessonState, Partial<Record<LessonAction, LessonState>>>>)[state]?.[action];
}

export function lessonBacklog(state: PersistedState): Record<LessonState | "extractionFailures", number> {
  const counts = Object.fromEntries([...LESSON_STATES, "extractionFailures"].map((key) => [key, 0])) as Record<LessonState | "extractionFailures", number>;
  for (const lesson of state.lessons) counts[lesson.state]++;
  counts.extractionFailures = state.extractionFailures.length;
  return counts;
}

export function emptyPersistedState(): PersistedState {
  return { version: STATE_VERSION, records: [], usedHandshakeNonces: [], lessons: [], decisionReceipts: [], extractionFailures: [], extractionJobs: [], recallSnapshots: [], recallUseEchoes: [], rivalryCapsules: [] };
}

export function decodePersistedState(raw: unknown, connection: LearningPeerConnection, secret: string): PersistedState | undefined {
  if (isState(raw, connection, secret)) return raw;
  if (isVersion5State(raw, connection, secret)) return { ...raw, version: STATE_VERSION, extractionJobs: [] };
  if (isVersion3State(raw, connection, secret)) {
    return { ...raw, version: STATE_VERSION, lessons: raw.lessons.map((lesson) => ({ ...lesson, lineageMac: mac(lessonLineageBody(lesson), secret) })), extractionJobs: [], recallSnapshots: [], recallUseEchoes: [], rivalryCapsules: [] };
  }
  if (isVersion4State(raw, connection, secret)) {
    return { ...raw, version: STATE_VERSION, extractionJobs: [], recallSnapshots: [], recallUseEchoes: [], rivalryCapsules: [] };
  }
  if (isLegacyState(raw, connection, secret)) {
    return { ...emptyPersistedState(), records: raw.records, usedHandshakeNonces: raw.usedHandshakeNonces };
  }
  return undefined;
}

export function prunePersistedState(state: PersistedState, now: Date, handshakeSkewMs: number, attributionRetentionMs: number): PersistedState {
  const nowMs = now.getTime();
  const nonceCutoff = nowMs - handshakeSkewMs;
  const attributionCutoff = nowMs - attributionRetentionMs;
  const retainedBundleIds = new Set(state.records.filter((record) => Date.parse(record.bundle.retention.expiresAt) > nowMs).map((record) => record.bundleId));
  const recallSnapshots = state.recallSnapshots.filter((snapshot) => Date.parse(snapshot.expiresAt) > attributionCutoff);
  const retainedSnapshotIds = new Set(recallSnapshots.map((snapshot) => snapshot.snapshotId));
  return {
    version: STATE_VERSION,
    records: state.records.filter((record) => retainedBundleIds.has(record.bundleId)),
    usedHandshakeNonces: state.usedHandshakeNonces.filter((nonce) => Date.parse(nonce.sentAt) >= nonceCutoff),
    lessons: state.lessons.map((lesson) => (Date.parse(lesson.validationDeadline) <= nowMs || !retainedBundleIds.has(lesson.bundleId)) && ["proposed", "validating", "promoted"].includes(lesson.state)
      ? { ...lesson, state: !retainedBundleIds.has(lesson.bundleId) ? "unsupported" as const : "expired" as const, tombstone: { action: !retainedBundleIds.has(lesson.bundleId) ? "mark_unsupported" as const : "expire" as const, at: now.toISOString(), reason: !retainedBundleIds.has(lesson.bundleId) ? "supporting bundle retention elapsed" : "validation deadline elapsed" } }
      : lesson),
    decisionReceipts: state.decisionReceipts,
    extractionFailures: state.extractionFailures,
    extractionJobs: state.extractionJobs.filter((job) => retainedBundleIds.has(job.bundleId)),
    recallSnapshots,
    recallUseEchoes: state.recallUseEchoes.filter((echo) => retainedSnapshotIds.has(echo.snapshotId)),
    rivalryCapsules: state.rivalryCapsules.filter((capsule) => retainedSnapshotIds.has(capsule.snapshotId))
  };
}

export function stateFitsQuota(state: PersistedState, maxRecords: number, maxStateBytes: number): boolean {
  return state.records.length <= maxRecords && Buffer.byteLength(canonicalJson(state), "utf8") <= maxStateBytes;
}

export function assertPersistedStateQuota(state: PersistedState, maxRecords: number, maxStateBytes: number): void {
  if (state.records.length > maxRecords) throw new LearningPeerError("learning peer record quota is exhausted");
  if (!stateFitsQuota(state, maxRecords, maxStateBytes)) throw new LearningPeerError("learning peer storage quota is exhausted");
}

export function assertExtractionClaimFitsQuota(state: PersistedState, maxRecords: number, maxStateBytes: number): void {
  const reserved = structuredClone(state);
  reserved.extractionJobs = reserved.extractionJobs.map((job) => job.state === "pending"
    ? { bundleId: job.bundleId, state: "running", claimId: "00000000-0000-4000-8000-000000000000", startedAt: "2000-01-01T00:00:00.000Z" }
    : job);
  assertPersistedStateQuota(reserved, maxRecords, maxStateBytes);
}

export function extractionQuotaFailure(state: PersistedState, jobIndex: number, bundleId: string, at: string, maxRecords: number, maxStateBytes: number): PersistedState {
  const terminal = structuredClone(state);
  terminal.extractionJobs.splice(jobIndex, 1);
  terminal.extractionFailures.push({ bundleId, reason: "extraction result exceeded storage quota", at });
  while (!stateFitsQuota(terminal, maxRecords, maxStateBytes) && terminal.extractionFailures.length > 1) terminal.extractionFailures.shift();
  if (!stateFitsQuota(terminal, maxRecords, maxStateBytes)) terminal.extractionFailures.pop();
  assertPersistedStateQuota(terminal, maxRecords, maxStateBytes);
  return terminal;
}

export function assertAttributionQuota(state: PersistedState, maxRecords: number, maxBytes: number): void {
  const count = state.recallSnapshots.length + state.recallUseEchoes.length + state.rivalryCapsules.length;
  if (count > maxRecords) throw new LearningPeerError("recall attribution quota is exhausted");
  const bytes = Buffer.byteLength(canonicalJson({ recallSnapshots: state.recallSnapshots, recallUseEchoes: state.recallUseEchoes, rivalryCapsules: state.rivalryCapsules }), "utf8");
  if (bytes > maxBytes) throw new LearningPeerError("recall attribution byte quota is exhausted");
}

export function decideLessonState(
  current: PersistedState,
  input: LessonDecisionRequest,
  decidedAt: string,
  secret: string
): { state: PersistedState; receipt: LessonDecisionReceipt; changed: boolean } {
  const decisionId = decisionIdentity(input);
  const existing = current.decisionReceipts.find((receipt) => receipt.decisionId === decisionId);
  if (existing) return { state: current, receipt: existing, changed: false };
  const state = structuredClone(current);
  const index = state.lessons.findIndex((lesson) => lesson.id === input.lessonId);
  if (index < 0) throw new LearningPeerError("lesson not found");
  const lesson = state.lessons[index]!;
  const nextState = decisionState(lesson.state, input.action);
  if (!nextState) throw new LearningPeerError("lesson action is not allowed in its current state");
  let successorLessonId: string | undefined;
  if (input.action === "supersede") {
    successorLessonId = input.successorLessonId;
    const successor = successorLessonId ? state.lessons.find((item) => item.id === successorLessonId) : undefined;
    if (!successor || successor.id === lesson.id || successor.project !== lesson.project || successor.state !== "promoted" || successor.supersedes !== undefined) {
      throw new LearningPeerError("supersede requires an unused promoted successor lesson in the same project");
    }
    state.lessons[state.lessons.indexOf(successor)] = { ...successor, supersedes: lesson.id };
  } else if (input.successorLessonId !== undefined) {
    throw new LearningPeerError("successor lesson is only valid for supersede");
  }
  const updated: PersistedLesson = { ...lesson, state: nextState };
  if (["rejected", "superseded", "expired", "forgotten", "unsupported"].includes(nextState)) {
    updated.tombstone = { action: input.action, at: decidedAt, reason: input.reason };
  }
  state.lessons[index] = updated;
  const body: Omit<LessonDecisionReceipt, "receiptMac"> = {
    schema: LESSON_DECISION_RECEIPT_SCHEMA, lessonId: lesson.id, action: input.action, state: nextState,
    decisionId, decidedAt, reason: input.reason, ...(successorLessonId ? { successorLessonId } : {})
  };
  const receipt = { ...body, receiptMac: mac(body, secret) };
  state.decisionReceipts.push(receipt);
  return { state, receipt, changed: true };
}

export function buildRecallSnapshotState(
  current: PersistedState,
  input: {
    project: string;
    scope: RecallScope;
    policyRevision: string;
    createdAt: string;
    expiresAt: string;
    maxLessons: number;
    maxSnapshots: number;
    secret: string;
  }
): { state: PersistedState; snapshot: PromotedRecallSnapshot; changed: boolean } {
  const eligible = current.lessons.filter((lesson) => lesson.state === "promoted" && recallScopeAllows(lesson, input.scope))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (eligible.length > input.maxLessons) throw new LearningPeerError("complete v1 recall snapshot exceeds configured lesson limit");
  const lessons: RecallLessonLineage[] = eligible.map((lesson) => {
    const record = current.records.find((item) => item.bundleId === lesson.bundleId);
    const terminalEvent = record?.bundle.eventLineage.find((event) => event.id === record.bundle.terminal.eventId);
    if (!record || !terminalEvent) throw new LearningPeerError("promoted lesson source bundle has no terminal event lineage");
    return {
      lessonId: lesson.id, bundleId: lesson.bundleId,
      terminalEvent: { id: record.bundle.terminal.eventId, digest: terminalEvent.digest },
      eventLineage: record.bundle.eventLineage.map(({ id, digest }) => ({ id, digest })),
      supportingEvidenceIds: [...lesson.supportingEvidenceIds], counterevidenceIds: [...lesson.counterevidenceIds],
      ...(lesson.supersedes ? { supersedes: lesson.supersedes } : {})
    };
  });
  const existing = current.recallSnapshots.find((item) => item.project === input.project
    && canonicalJson(item.scope) === canonicalJson(input.scope) && item.policyRevision === input.policyRevision
    && item.expiresAt === input.expiresAt && canonicalJson(item.lessons) === canonicalJson(lessons)
    && Date.parse(item.expiresAt) > Date.parse(input.createdAt));
  if (existing) return { state: current, snapshot: existing, changed: false };
  if (current.recallSnapshots.length >= input.maxSnapshots) throw new LearningPeerError("recall snapshot quota is exhausted");
  const snapshotId = recallSnapshotIdentity(input.project, input.scope, input.policyRevision, input.expiresAt, lessons);
  const body: Omit<PromotedRecallSnapshot, "snapshotDigest" | "snapshotMac"> = {
    schema: PROMOTED_RECALL_SNAPSHOT_SCHEMA, snapshotId, project: input.project,
    scope: recallScopeBody(input.scope), policyRevision: input.policyRevision,
    createdAt: input.createdAt, expiresAt: input.expiresAt, lessons
  };
  const digestBody = { ...body, snapshotDigest: recallSnapshotDigest(body) };
  const snapshot: PromotedRecallSnapshot = { ...digestBody, snapshotMac: mac(digestBody, input.secret) };
  const state = structuredClone(current);
  state.recallSnapshots.push(snapshot);
  return { state, snapshot, changed: true };
}

export function recordRecallUseState(
  current: PersistedState,
  input: RecallUseRequest,
  usedAt: string,
  secret: string
): { state: PersistedState; echo: RecallUseEcho; changed: boolean } {
  const snapshot = current.recallSnapshots.find((item) => item.snapshotId === input.snapshotId && item.snapshotDigest === input.snapshotDigest);
  if (!snapshot) throw new LearningPeerError("recall snapshot is missing or expired");
  const echoId = recallUseEchoIdentity(snapshot.snapshotId, input.useId);
  const existing = current.recallUseEchoes.find((item) => item.echoId === echoId);
  if (existing) {
    if (existing.snapshotDigest !== input.snapshotDigest || canonicalJson(existing.consultedLessonIds) !== canonicalJson(input.consultedLessonIds)) {
      throw new LearningPeerError("recall use id conflicts with an existing attribution");
    }
    return { state: current, echo: existing, changed: false };
  }
  if (Date.parse(snapshot.expiresAt) <= Date.parse(usedAt)) throw new LearningPeerError("recall snapshot is missing or expired");
  const served = new Set(snapshot.lessons.map((lesson) => lesson.lessonId));
  if (!input.consultedLessonIds.every((lessonId) => served.has(lessonId))) throw new LearningPeerError("consulted lessons are not an exact snapshot subset");
  const body: Omit<RecallUseEcho, "attributionMac"> = {
    schema: RECALL_USE_ECHO_SCHEMA, echoId, snapshotId: snapshot.snapshotId,
    snapshotDigest: snapshot.snapshotDigest, useId: input.useId,
    consultedLessonIds: [...input.consultedLessonIds], usedAt
  };
  const echo: RecallUseEcho = { ...body, attributionMac: mac(body, secret) };
  const state = structuredClone(current);
  state.recallUseEchoes.push(echo);
  return { state, echo, changed: true };
}

export function createRivalryCapsuleState(
  current: PersistedState,
  input: RivalryCapsuleRequest,
  createdAt: string,
  secret: string
): { state: PersistedState; capsule: RivalryCapsule; changed: boolean } {
  const snapshot = current.recallSnapshots.find((item) => item.snapshotId === input.snapshotId && item.snapshotDigest === input.snapshotDigest);
  if (!snapshot) throw new LearningPeerError("rivalry capsule snapshot is missing or expired");
  const capsuleId = rivalryCapsuleIdentity(input.experimentId, input.controlArmId, snapshot.snapshotId);
  const existing = current.rivalryCapsules.find((item) => item.capsuleId === capsuleId);
  if (existing) return { state: current, capsule: existing, changed: false };
  if (Date.parse(snapshot.expiresAt) <= Date.parse(createdAt)) throw new LearningPeerError("rivalry capsule snapshot is missing or expired");
  const body: Omit<RivalryCapsule, "lineageMac"> = {
    schema: RIVALRY_CAPSULE_SCHEMA, capsuleId, experimentId: input.experimentId,
    controlArmId: input.controlArmId, snapshotId: snapshot.snapshotId,
    snapshotDigest: snapshot.snapshotDigest, createdAt
  };
  const capsule: RivalryCapsule = { ...body, lineageMac: mac(body, secret) };
  const state = structuredClone(current);
  state.rivalryCapsules.push(capsule);
  return { state, capsule, changed: true };
}
