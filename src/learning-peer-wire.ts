import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { maskSecrets } from "./sanitize.js";

export const LEARNING_BUNDLE_SCHEMA = "memory-manager.learning-evidence-bundle/v1";
export const PEER_HANDSHAKE_SCHEMA = "memory-manager.peer-handshake/v1";
export const DELIVERY_RECEIPT_SCHEMA = "memory-manager.delivery-receipt/v1";
export const PROMOTED_RECALL_SNAPSHOT_SCHEMA = "memory-manager.promoted-recall-snapshot/v1";
export const RECALL_USE_ECHO_SCHEMA = "memory-manager.recall-use-echo/v1";
export const RIVALRY_CAPSULE_SCHEMA = "memory-manager.rivalry-capsule/v1";
export const LESSON_CANDIDATE_SCHEMA = "memory-manager.lesson-candidates/v1";
export const LESSON_DECISION_RECEIPT_SCHEMA = "memory-manager.lesson-decision-receipt/v1";
const MAX_LESSONS_PER_BUNDLE = 10;
const MAX_BUNDLE_BYTES = 256 * 1024;
const MAX_OBSERVATIONS = 100;
const MAX_TEXT_CHARS = 4_000;
const MAX_CANONICAL_DEPTH = 8;
const MAX_CANONICAL_NODES = 4_096;
const MAX_RECALL_LESSONS = MAX_LESSONS_PER_BUNDLE * MAX_OBSERVATIONS;
const DIGEST = /^[a-f0-9]{64}$/;
const UTC_ISO_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const BUNDLE_ID = /^[a-f0-9]{64}$/;
const EVIDENCE_ID = /^(?:summary|(?:action|artifact|build|check|counterevidence|evidence|event|gate|observation|review|terminal|test|validation|verification)-[0-9]{1,10}|[a-f0-9]{64})$/;
const HANDSHAKE_NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type LearningPeerConnection = {
  revision: string;
  producer: string;
  consumer: string;
  project: string;
  channel: string;
  trustAnchorId: string;
  secretRef: string;
  activeAt: string;
  expiresAt: string;
  revokedAt?: string;
  bundleSchemas: string[];
  receiptSchemas: string[];
  capabilityRevision: string;
};

export type HandshakeRequest = {
  schema: typeof PEER_HANDSHAKE_SCHEMA;
  connectionRevision: string;
  producer: string;
  consumer: string;
  project: string;
  channel: string;
  bundleSchemas: string[];
  receiptSchemas: string[];
  nonce: string;
  sentAt: string;
  mac: string;
};

export type LearningPeerSession = {
  schema: "memory-manager.peer-session/v1";
  connectionRevision: string;
  producer: string;
  consumer: string;
  project: string;
  channel: string;
  trustAnchorId: string;
  capabilityRevision: string;
  bundleSchema: typeof LEARNING_BUNDLE_SCHEMA;
  receiptSchema: typeof DELIVERY_RECEIPT_SCHEMA;
  issuedAt: string;
  expiresAt: string;
  sessionId: string;
  sessionMac: string;
};

export const LEARNING_EVIDENCE_KINDS = [
  "action", "build", "check", "gate", "review", "terminal", "test", "validation", "verification"
] as const;
export type LearningEvidenceKind = (typeof LEARNING_EVIDENCE_KINDS)[number];

export type LearningEvidence = { id: string; kind: LearningEvidenceKind; text: string };

export type LearningEvidenceBundle = {
  schema: typeof LEARNING_BUNDLE_SCHEMA;
  bundleId: string;
  producer: string;
  project: string;
  terminal: { disposition: "success" | "failure" | "cancelled"; occurredAt: string; eventId: string };
  eventLineage: { id: string; digest: string }[];
  manifestDigest: string;
  diffDigest: string;
  artifacts: { id: string; digest: string }[];
  observations: LearningEvidence[];
  counterevidence: LearningEvidence[];
  cost: { inputTokens: number; outputTokens: number };
  retention: { expiresAt: string };
  payloadDigest: string;
};

export type IngestRequest = {
  session: LearningPeerSession;
  bundle: LearningEvidenceBundle;
  mac: string;
};

export type BundleExtractionPacket = {
  bundleId: string;
  project: string;
  terminal: LearningEvidenceBundle["terminal"];
  observations: LearningEvidence[];
  counterevidence: LearningEvidence[];
};

export const LESSON_STATES = ["proposed", "validating", "promoted", "rejected", "superseded", "expired", "forgotten", "unsupported"] as const;
export type LessonState = (typeof LESSON_STATES)[number];
export type LessonAction = "begin_validation" | "promote" | "reject" | "supersede" | "expire" | "forget" | "mark_unsupported";
export type RecallScope = { role: string; profile: string; taskClass: string };
export type LessonCandidate = {
  claim: string;
  confidence: "low" | "medium" | "high";
  causalStrength: "observed" | "correlated" | "hypothesized";
  supportingEvidenceIds: string[];
  counterevidenceIds: string[];
  allowedRecallScopes?: RecallScope[];
};
export type LessonExtraction = { schema: typeof LESSON_CANDIDATE_SCHEMA; candidates: LessonCandidate[] };
export type PersistedLesson = LessonCandidate & {
  id: string;
  bundleId: string;
  project: string;
  state: LessonState;
  extractorVersion: string;
  extractedAt: string;
  validationDeadline: string;
  dedupKey: string;
  lineageMac: string;
  supersedes?: string;
  tombstone?: { action: LessonAction; at: string; reason: string };
};
export type LessonDecisionRequest = {
  session: LearningPeerSession;
  lessonId: string;
  action: LessonAction;
  reason: string;
  successorLessonId?: string;
};
export type LessonDecisionReceipt = {
  schema: typeof LESSON_DECISION_RECEIPT_SCHEMA;
  lessonId: string;
  action: LessonAction;
  state: LessonState;
  decisionId: string;
  decidedAt: string;
  reason: string;
  successorLessonId?: string;
  receiptMac: string;
};
export type ExtractorBenchmark = { claimSupportPrecision: number; usefulLessonRecall: number; unsupportedClaimRejection: number };
export type LessonListItem = PersistedLesson & { allowedActions: LessonAction[] };
export type LessonPage = { items: LessonListItem[]; nextCursor?: string; backlog: Record<LessonState | "extractionFailures", number> };

export type RecallLessonLineage = {
  lessonId: string;
  bundleId: string;
  terminalEvent: { id: string; digest: string };
  eventLineage: { id: string; digest: string }[];
  supportingEvidenceIds: string[];
  counterevidenceIds: string[];
  supersedes?: string;
};
export type PromotedRecallSnapshot = {
  schema: typeof PROMOTED_RECALL_SNAPSHOT_SCHEMA;
  snapshotId: string;
  snapshotDigest: string;
  snapshotMac: string;
  project: string;
  scope: RecallScope;
  policyRevision: string;
  createdAt: string;
  expiresAt: string;
  lessons: RecallLessonLineage[];
};
export type RecallUseEcho = {
  schema: typeof RECALL_USE_ECHO_SCHEMA;
  echoId: string;
  snapshotId: string;
  snapshotDigest: string;
  useId: string;
  consultedLessonIds: string[];
  usedAt: string;
  attributionMac: string;
};
export type RecallUseRequest = {
  session: LearningPeerSession;
  snapshotId: string;
  snapshotDigest: string;
  useId: string;
  consultedLessonIds: string[];
  mac: string;
};
export type RivalryCapsule = {
  schema: typeof RIVALRY_CAPSULE_SCHEMA;
  capsuleId: string;
  experimentId: string;
  controlArmId: string;
  snapshotId: string;
  snapshotDigest: string;
  createdAt: string;
  lineageMac: string;
};
export type RivalryCapsuleRequest = {
  session: LearningPeerSession;
  experimentId: string;
  controlArmId: string;
  snapshotId: string;
  snapshotDigest: string;
  mac: string;
};
export type RecallAttribution = RecallUseEcho & { snapshot: PromotedRecallSnapshot; rivalryCapsules: RivalryCapsule[] };

export type DeliveryReceipt = {
  schema: typeof DELIVERY_RECEIPT_SCHEMA;
  bundleId: string;
  payloadDigest: string;
  bundleSchema: typeof LEARNING_BUNDLE_SCHEMA;
  consumer: string;
  consumerVersion: string;
  capabilityRevision: string;
  connectionRevision: string;
  trustAnchorId: string;
  channel: string;
  receiptGeneration: number;
  ingestedAt: string;
  storageRecordId: string;
  receiptMac: string;
};

export class LearningPeerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LearningPeerError";
  }
}

export type LearningPeerOptions = {
  dataDir: string;
  connection: LearningPeerConnection;
  resolveSecret: (secretRef: string) => Promise<string>;
  now?: () => Date;
  consumerVersion?: string;
  maxRecords?: number;
  maxStateBytes?: number;
  handshakeSkewMs?: number;
  maxHandshakeNonces?: number;
  maxQuarantineRecords?: number;
  maxQuarantineBytes?: number;
  quarantineRetentionMs?: number;
  extractor?: (packet: BundleExtractionPacket, signal?: AbortSignal) => Promise<unknown>;
  extractorVersion?: string;
  extractorBenchmark?: ExtractorBenchmark;
  validationDeadlineMs?: number;
  recallSnapshotTtlMs?: number;
  recallPolicyRevision?: string;
  maxRecallLessons?: number;
  maxRecallSnapshots?: number;
  maxAttributionRecords?: number;
  maxAttributionBytes?: number;
  attributionRetentionMs?: number;
  extractionLeaseMs?: number;
  extractorTimeoutMs?: number;
  maxConcurrentExtractions?: number;
};

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new LearningPeerError("canonical payload contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new LearningPeerError("canonical payload contains an unsupported value");
}

export function canonicalSnapshot<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

export function without<T extends Record<string, unknown>, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const { [key]: _removed, ...rest } = value;
  return rest;
}

export function mac(value: unknown, secret: string): string {
  return createHmac("sha256", secret).update(canonicalJson(value), "utf8").digest("hex");
}

export function constantTimeEqual(left: unknown, right: string): boolean {
  if (typeof left !== "string" || !DIGEST.test(left) || !DIGEST.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

export function signHandshakeRequest(request: Omit<HandshakeRequest, "mac">, secret: string): string {
  return mac(request, secret);
}

export function canonicalBundleDigest(bundle: Omit<LearningEvidenceBundle, "payloadDigest"> | LearningEvidenceBundle): string {
  const { payloadDigest: _ignored, ...payload } = bundle as LearningEvidenceBundle;
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

// Every delivery proves possession of the connection secret over this exact session and canonical bundle.
export function signIngestRequest(sessionId: string, bundle: LearningEvidenceBundle, secret: string): string {
  return mac({ sessionId, payloadDigest: canonicalBundleDigest(bundle) }, secret);
}

function decisionRequestBody(input: Pick<LessonDecisionRequest, "lessonId" | "action" | "reason" | "successorLessonId"> & { sessionId?: string }): Record<string, string> {
  return { ...(input.sessionId ? { sessionId: input.sessionId } : {}), lessonId: input.lessonId, action: input.action, reason: input.reason, ...(input.successorLessonId ? { successorLessonId: input.successorLessonId } : {}) };
}

export function signLessonDecisionRequest(request: LessonDecisionRequest, secret: string): string {
  return mac(decisionRequestBody({ ...request, sessionId: request.session.sessionId }), secret);
}

export function decisionIdentity(input: Pick<LessonDecisionRequest, "lessonId" | "action" | "reason" | "successorLessonId">): string {
  return `decision-${createHash("sha256").update(canonicalJson(decisionRequestBody(input))).digest("hex").slice(0, 24)}`;
}

export function recallScopeBody(scope: RecallScope): RecallScope {
  return { role: scope.role, profile: scope.profile, taskClass: scope.taskClass };
}
export function lessonLineageBody(input: { bundleId: string; project: string; supportingEvidenceIds: string[]; counterevidenceIds: string[]; allowedRecallScopes?: RecallScope[] }): Record<string, unknown> {
  return { bundleId: input.bundleId, project: input.project, supportingEvidenceIds: input.supportingEvidenceIds, counterevidenceIds: input.counterevidenceIds,
    ...(input.allowedRecallScopes === undefined ? {} : { allowedRecallScopes: input.allowedRecallScopes }) };
}

export function recallSnapshotIdentity(project: string, scope: RecallScope, policyRevision: string, expiresAt: string, lessons: RecallLessonLineage[]): string {
  return `snapshot-${createHash("sha256").update(canonicalJson({ project, scope: recallScopeBody(scope), policyRevision, expiresAt, lessons })).digest("hex").slice(0, 24)}`;
}

export function recallSnapshotDigest(snapshot: Omit<PromotedRecallSnapshot, "snapshotDigest" | "snapshotMac">): string {
  return createHash("sha256").update(canonicalJson(snapshot), "utf8").digest("hex");
}
export function snapshotMacBody(snapshot: Omit<PromotedRecallSnapshot, "snapshotMac">): Omit<PromotedRecallSnapshot, "snapshotMac"> {
  return snapshot;
}

export function recallUseEchoIdentity(snapshotId: string, useId: string): string {
  return `echo-${createHash("sha256").update(canonicalJson({ snapshotId, useId })).digest("hex").slice(0, 24)}`;
}

export function signRecallUseRequest(request: Omit<RecallUseRequest, "mac">, secret: string): string {
  return mac({ sessionId: request.session.sessionId, snapshotId: request.snapshotId, snapshotDigest: request.snapshotDigest, useId: request.useId, consultedLessonIds: request.consultedLessonIds }, secret);
}

export function rivalryCapsuleIdentity(experimentId: string, controlArmId: string, snapshotId: string): string {
  return `rivalry-${createHash("sha256").update(canonicalJson({ experimentId, controlArmId, snapshotId })).digest("hex").slice(0, 24)}`;
}

export function signRivalryCapsuleRequest(request: Omit<RivalryCapsuleRequest, "mac">, secret: string): string {
  return mac({ sessionId: request.session.sessionId, experimentId: request.experimentId, controlArmId: request.controlArmId, snapshotId: request.snapshotId, snapshotDigest: request.snapshotDigest }, secret);
}

export function verifyDeliveryReceipt(receipt: DeliveryReceipt, secret: string): boolean {
  return isReceiptShape(receipt) && constantTimeEqual(receipt.receiptMac, mac(without(receipt, "receiptMac"), secret));
}

export function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

export function isBoundedCanonicalInput(value: unknown): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  const seen = new WeakSet<object>();
  let nodes = 0;
  let bytes = 0;
  const charge = (text: string): boolean => {
    if (text.length > MAX_BUNDLE_BYTES) return false;
    bytes += Buffer.byteLength(text, "utf8");
    return bytes <= MAX_BUNDLE_BYTES;
  };
  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > MAX_CANONICAL_NODES || current.depth > MAX_CANONICAL_DEPTH) return false;
    if (current.value === null || typeof current.value === "boolean") {
      if (!charge(String(current.value))) return false;
      continue;
    }
    if (typeof current.value === "string") {
      if (current.value.length > MAX_BUNDLE_BYTES) return false;
      if (!charge(JSON.stringify(current.value))) return false;
      continue;
    }
    if (typeof current.value === "number") {
      if (!Number.isFinite(current.value) || !charge(JSON.stringify(current.value))) return false;
      continue;
    }
    if (typeof current.value !== "object") return false;
    if (seen.has(current.value)) return false;
    seen.add(current.value);
    if (Array.isArray(current.value)) {
      if (current.value.length > MAX_OBSERVATIONS || !charge("[],".repeat(current.value.length))) return false;
      for (const nested of current.value) stack.push({ value: nested, depth: current.depth + 1 });
      continue;
    }
    const prototype = Object.getPrototypeOf(current.value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Object.keys(current.value);
    if (keys.length > 32 || !charge("{},".repeat(keys.length))) return false;
    for (const key of keys) {
      if (key.length > MAX_BUNDLE_BYTES) return false;
      if (!charge(JSON.stringify(key))) return false;
      const descriptor = Object.getOwnPropertyDescriptor(current.value, key);
      if (!descriptor || descriptor.get || descriptor.set) return false;
      stack.push({ value: descriptor.value, depth: current.depth + 1 });
    }
  }
  return true;
}

export function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !UTC_ISO_MILLIS.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

export function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value) && !/^[A-Za-z]:[\\/]/.test(value) && maskSecrets(value) === value;
}

export function validBundleId(value: unknown): value is string { return typeof value === "string" && BUNDLE_ID.test(value); }

export function validEvidenceId(value: unknown): value is string { return typeof value === "string" && EVIDENCE_ID.test(value); }

export function validHandshakeNonce(value: unknown): value is string { return typeof value === "string" && HANDSHAKE_NONCE.test(value); }

export function validDigest(value: unknown): value is string { return typeof value === "string" && DIGEST.test(value); }

export function safeBundleId(value: unknown): string {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>).bundleId : undefined;
  return validBundleId(candidate) ? candidate : "unknown";
}

export function safeDigest(value: unknown): string {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>).payloadDigest : undefined;
  return validDigest(candidate) ? candidate : "unknown";
}

export function isConnection(value: unknown): value is LearningPeerConnection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const connection = value as Record<string, unknown>;
  const allowedKeys = connection.revokedAt === undefined
    ? ["revision", "producer", "consumer", "project", "channel", "trustAnchorId", "secretRef", "activeAt", "expiresAt", "bundleSchemas", "receiptSchemas", "capabilityRevision"]
    : ["revision", "producer", "consumer", "project", "channel", "trustAnchorId", "secretRef", "activeAt", "expiresAt", "revokedAt", "bundleSchemas", "receiptSchemas", "capabilityRevision"];
  return exactKeys(connection, allowedKeys) && validId(connection.revision) && validId(connection.producer) && validId(connection.consumer)
    && typeof connection.project === "string" && connection.project.length > 0 && connection.project.length <= 200
    && typeof connection.channel === "string" && connection.channel.length > 0 && connection.channel.length <= 500
    && validId(connection.trustAnchorId) && typeof connection.secretRef === "string" && connection.secretRef.length > 0
    && validDate(connection.activeAt) && validDate(connection.expiresAt) && (connection.revokedAt === undefined || validDate(connection.revokedAt))
    && Array.isArray(connection.bundleSchemas) && connection.bundleSchemas.every((schema) => typeof schema === "string")
    && Array.isArray(connection.receiptSchemas) && connection.receiptSchemas.every((schema) => typeof schema === "string") && validId(connection.capabilityRevision);
}

// Evidence text is deliberately an enum, not a human-provided sentence. The semantic detail needed
// for learning is carried by the typed `kind`; this field is only a safe, stable outcome marker.

const SAFE_EVIDENCE_TEXT = new Set([
  "Build passed.", "Build failed.", "Test passed.", "Test failed.", "Validation passed.", "Validation failed.",
  "Check completed.", "Check skipped.", "빌드 성공.", "빌드 실패.", "테스트 성공.", "테스트 실패.",
  "검증 성공.", "검증 실패.", "검증 완료.", "검증 건너뜀."
]);
const SAFE_EVIDENCE_KINDS: ReadonlySet<string> = new Set(LEARNING_EVIDENCE_KINDS);

export function safeEvidenceText(text: unknown): boolean {
  return typeof text === "string" && SAFE_EVIDENCE_TEXT.has(text);
}

export function validEvidence(values: unknown): values is LearningEvidence[] {
  return Array.isArray(values) && values.length <= MAX_OBSERVATIONS && values.every((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return exactKeys(record, ["id", "kind", "text"]) && validEvidenceId(record.id)
      && typeof record.kind === "string" && SAFE_EVIDENCE_KINDS.has(record.kind) && safeEvidenceText(record.text);
  });
}

export function isHandshakeRequest(value: unknown): value is HandshakeRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return exactKeys(request, ["schema", "connectionRevision", "producer", "consumer", "project", "channel", "bundleSchemas", "receiptSchemas", "nonce", "sentAt", "mac"])
    && request.schema === PEER_HANDSHAKE_SCHEMA && validId(request.connectionRevision) && validId(request.producer) && validId(request.consumer)
    && typeof request.project === "string" && request.project.length > 0 && request.project.length <= 200 && typeof request.channel === "string" && request.channel.length > 0 && request.channel.length <= 500
    && Array.isArray(request.bundleSchemas) && request.bundleSchemas.every((schema) => typeof schema === "string") && Array.isArray(request.receiptSchemas) && request.receiptSchemas.every((schema) => typeof schema === "string")
    && request.bundleSchemas.length <= MAX_OBSERVATIONS && request.receiptSchemas.length <= MAX_OBSERVATIONS
    && request.bundleSchemas.every((schema) => schema.length <= 200) && request.receiptSchemas.every((schema) => schema.length <= 200)
    && validHandshakeNonce(request.nonce) && validDate(request.sentAt) && validDigest(request.mac);
}

export function isSession(value: unknown): value is LearningPeerSession {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const session = value as Record<string, unknown>;
  return exactKeys(session, ["schema", "connectionRevision", "producer", "consumer", "project", "channel", "trustAnchorId", "capabilityRevision", "bundleSchema", "receiptSchema", "issuedAt", "expiresAt", "sessionId", "sessionMac"])
    && session.schema === "memory-manager.peer-session/v1" && validId(session.connectionRevision) && validId(session.producer) && validId(session.consumer)
    && typeof session.project === "string" && typeof session.channel === "string" && validId(session.trustAnchorId) && validId(session.capabilityRevision)
    && session.bundleSchema === LEARNING_BUNDLE_SCHEMA && session.receiptSchema === DELIVERY_RECEIPT_SCHEMA && validDate(session.issuedAt) && validDate(session.expiresAt)
    && typeof session.sessionId === "string" && validDigest(session.sessionMac);
}

export function bundleError(value: unknown, connection: LearningPeerConnection, now: Date, requireTerminalLineage = true): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid learning evidence bundle";
  const bundle = value as Record<string, unknown>;
  if (!exactKeys(bundle, ["schema", "bundleId", "producer", "project", "terminal", "eventLineage", "manifestDigest", "diffDigest", "artifacts", "observations", "counterevidence", "cost", "retention", "payloadDigest"])) return "invalid learning evidence bundle";
  const terminal = bundle.terminal as Record<string, unknown> | undefined;
  const cost = bundle.cost as Record<string, unknown> | undefined;
  const retention = bundle.retention as Record<string, unknown> | undefined;
  const lineageOk = Array.isArray(bundle.eventLineage) && bundle.eventLineage.length > 0 && bundle.eventLineage.length <= MAX_OBSERVATIONS
    && bundle.eventLineage.every((event) => !!event && typeof event === "object" && !Array.isArray(event) && exactKeys(event as Record<string, unknown>, ["id", "digest"]) && validEvidenceId((event as Record<string, unknown>).id) && validDigest((event as Record<string, unknown>).digest));
  const artifactsOk = Array.isArray(bundle.artifacts) && bundle.artifacts.length <= MAX_OBSERVATIONS
    && bundle.artifacts.every((artifact) => !!artifact && typeof artifact === "object" && !Array.isArray(artifact) && exactKeys(artifact as Record<string, unknown>, ["id", "digest"]) && validEvidenceId((artifact as Record<string, unknown>).id) && validDigest((artifact as Record<string, unknown>).digest));
  const valid = bundle.schema === LEARNING_BUNDLE_SCHEMA && validBundleId(bundle.bundleId) && validId(bundle.producer) && typeof bundle.project === "string" && bundle.project.length > 0 && bundle.project.length <= 200 && validDigest(bundle.payloadDigest)
    && !!terminal && !Array.isArray(terminal) && exactKeys(terminal, ["disposition", "occurredAt", "eventId"]) && ["success", "failure", "cancelled"].includes(String(terminal.disposition)) && validDate(terminal.occurredAt) && validEvidenceId(terminal.eventId)
    && lineageOk && (!requireTerminalLineage || (bundle.eventLineage as { id: string }[]).some((event) => event.id === terminal.eventId)) && validDigest(bundle.manifestDigest) && validDigest(bundle.diffDigest) && artifactsOk && validEvidence(bundle.observations) && validEvidence(bundle.counterevidence)
    && !!cost && exactKeys(cost, ["inputTokens", "outputTokens"]) && Number.isInteger(cost.inputTokens) && (cost.inputTokens as number) >= 0 && Number.isInteger(cost.outputTokens) && (cost.outputTokens as number) >= 0
    && !!retention && exactKeys(retention, ["expiresAt"]) && validDate(retention.expiresAt);
  if (!valid) return "invalid learning evidence bundle";
  if (bundle.producer !== connection.producer || bundle.project !== connection.project) return "bundle producer or project is not allowed";
  if (Date.parse((retention as { expiresAt: string }).expiresAt) <= now.getTime()) return "bundle retention is already expired";
  try { if (Buffer.byteLength(canonicalJson(bundle), "utf8") > MAX_BUNDLE_BYTES) return `bundle exceeds ${MAX_BUNDLE_BYTES} bytes`; }
  catch { return "invalid learning evidence bundle"; }
  return undefined;
}

export function isReceiptShape(value: unknown): value is DeliveryReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  return exactKeys(receipt, ["schema", "bundleId", "payloadDigest", "bundleSchema", "consumer", "consumerVersion", "capabilityRevision", "connectionRevision", "trustAnchorId", "channel", "receiptGeneration", "ingestedAt", "storageRecordId", "receiptMac"])
    && receipt.schema === DELIVERY_RECEIPT_SCHEMA && validId(receipt.bundleId) && validDigest(receipt.payloadDigest) && receipt.bundleSchema === LEARNING_BUNDLE_SCHEMA
    && validId(receipt.consumer) && typeof receipt.consumerVersion === "string" && receipt.consumerVersion.length > 0 && validId(receipt.capabilityRevision) && validId(receipt.connectionRevision)
    && validId(receipt.trustAnchorId) && typeof receipt.channel === "string" && receipt.channel.length > 0 && Number.isInteger(receipt.receiptGeneration) && (receipt.receiptGeneration as number) > 0
    && validDate(receipt.ingestedAt) && validId(receipt.storageRecordId) && validDigest(receipt.receiptMac);
}

export function validReason(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= 500 && maskSecrets(value) === value; }

export function validLessonAction(value: unknown): value is LessonAction { return ["begin_validation", "promote", "reject", "supersede", "expire", "forget", "mark_unsupported"].includes(String(value)); }

export function isLessonCandidate(value: unknown, evidenceIds: Set<string>): value is LessonCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const keys = candidate.allowedRecallScopes === undefined
    ? ["claim", "confidence", "causalStrength", "supportingEvidenceIds", "counterevidenceIds"]
    : ["claim", "confidence", "causalStrength", "supportingEvidenceIds", "counterevidenceIds", "allowedRecallScopes"];
  return exactKeys(candidate, keys)
    && typeof candidate.claim === "string" && candidate.claim.trim().length > 0 && candidate.claim.length <= MAX_TEXT_CHARS && maskSecrets(candidate.claim) === candidate.claim
    && ["low", "medium", "high"].includes(String(candidate.confidence)) && ["observed", "correlated", "hypothesized"].includes(String(candidate.causalStrength))
    && Array.isArray(candidate.supportingEvidenceIds) && candidate.supportingEvidenceIds.length > 0 && candidate.supportingEvidenceIds.length <= MAX_OBSERVATIONS
    && candidate.supportingEvidenceIds.every((id) => typeof id === "string" && evidenceIds.has(id))
    && Array.isArray(candidate.counterevidenceIds) && candidate.counterevidenceIds.length <= MAX_OBSERVATIONS
    && candidate.counterevidenceIds.every((id) => typeof id === "string" && evidenceIds.has(id))
    && (candidate.allowedRecallScopes === undefined || Array.isArray(candidate.allowedRecallScopes) && candidate.allowedRecallScopes.length <= MAX_OBSERVATIONS
      && candidate.allowedRecallScopes.every(isRecallScope) && new Set(candidate.allowedRecallScopes.map(canonicalJson)).size === candidate.allowedRecallScopes.length);
}

export function isLessonExtraction(value: unknown, packet: BundleExtractionPacket): value is LessonExtraction {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const extraction = value as Record<string, unknown>;
  const evidenceIds = new Set([...packet.observations, ...packet.counterevidence].map((item) => item.id));
  return exactKeys(extraction, ["schema", "candidates"]) && extraction.schema === LESSON_CANDIDATE_SCHEMA && Array.isArray(extraction.candidates)
    && extraction.candidates.length <= MAX_LESSONS_PER_BUNDLE && extraction.candidates.every((candidate) => isLessonCandidate(candidate, evidenceIds));
}

export function isRecallScope(value: unknown): value is RecallScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const scope = value as Record<string, unknown>;
  return exactKeys(scope, ["role", "profile", "taskClass"]) && validId(scope.role) && validId(scope.profile) && validId(scope.taskClass);
}

export function validLessonIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_OBSERVATIONS && value.every(validId) && new Set(value).size === value.length;
}

export function isRecallEvent(value: unknown): value is { id: string; digest: string } {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && exactKeys(value as Record<string, unknown>, ["id", "digest"])
    && validEvidenceId((value as Record<string, unknown>).id) && validDigest((value as Record<string, unknown>).digest);
}

export function isRecallLessonLineage(value: unknown): value is RecallLessonLineage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const lesson = value as Record<string, unknown>;
  const keys = lesson.supersedes === undefined
    ? ["lessonId", "bundleId", "terminalEvent", "eventLineage", "supportingEvidenceIds", "counterevidenceIds"]
    : ["lessonId", "bundleId", "terminalEvent", "eventLineage", "supportingEvidenceIds", "counterevidenceIds", "supersedes"];
  return exactKeys(lesson, keys) && validId(lesson.lessonId) && validBundleId(lesson.bundleId)
    && isRecallEvent(lesson.terminalEvent) && Array.isArray(lesson.eventLineage) && lesson.eventLineage.length > 0
    && lesson.eventLineage.length <= MAX_OBSERVATIONS && lesson.eventLineage.every(isRecallEvent)
    && lesson.eventLineage.some((event) => event.id === (lesson.terminalEvent as { id: string }).id && event.digest === (lesson.terminalEvent as { digest: string }).digest)
    && validLessonIdList(lesson.supportingEvidenceIds) && lesson.supportingEvidenceIds.length > 0
    && validLessonIdList(lesson.counterevidenceIds) && (lesson.supersedes === undefined || validId(lesson.supersedes));
}

export function isRecallSnapshot(value: unknown, connection: LearningPeerConnection, secret: string): value is PromotedRecallSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snapshot = value as Record<string, unknown>;
  const keys = ["schema", "snapshotId", "snapshotDigest", "snapshotMac", "project", "scope", "policyRevision", "createdAt", "expiresAt", "lessons"];
  if (!exactKeys(snapshot, keys) || snapshot.schema !== PROMOTED_RECALL_SNAPSHOT_SCHEMA || !validId(snapshot.snapshotId)
    || !validDigest(snapshot.snapshotDigest) || !validDigest(snapshot.snapshotMac) || snapshot.project !== connection.project || !isRecallScope(snapshot.scope)
    || !validId(snapshot.policyRevision) || !validDate(snapshot.createdAt) || !validDate(snapshot.expiresAt)
    || !Array.isArray(snapshot.lessons) || snapshot.lessons.length > MAX_RECALL_LESSONS
    || !snapshot.lessons.every(isRecallLessonLineage) || new Set(snapshot.lessons.map((lesson) => (lesson as RecallLessonLineage).lessonId)).size !== snapshot.lessons.length) return false;
  const { snapshotDigest, snapshotMac, ...body } = snapshot as PromotedRecallSnapshot;
  return Date.parse(snapshot.expiresAt) > Date.parse(snapshot.createdAt)
    && snapshot.snapshotId === recallSnapshotIdentity(snapshot.project, snapshot.scope, snapshot.policyRevision, snapshot.expiresAt, snapshot.lessons)
    && constantTimeEqual(snapshotDigest, recallSnapshotDigest(body))
    && constantTimeEqual(snapshotMac, mac({ ...body, snapshotDigest }, secret));
}

export function recallScopeAllows(lesson: PersistedLesson, scope: RecallScope): boolean {
  // Lessons without an explicit allow-list are intentionally unavailable to scoped recall.
  return !!lesson.allowedRecallScopes?.some((allowed) => canonicalJson(allowed) === canonicalJson(scope));
}

export function isRecallUseEcho(value: unknown, snapshots: PromotedRecallSnapshot[], secret: string): value is RecallUseEcho {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const echo = value as Record<string, unknown>;
  if (!exactKeys(echo, ["schema", "echoId", "snapshotId", "snapshotDigest", "useId", "consultedLessonIds", "usedAt", "attributionMac"])
    || echo.schema !== RECALL_USE_ECHO_SCHEMA || !validId(echo.echoId) || !validId(echo.snapshotId) || !validDigest(echo.snapshotDigest) || !validId(echo.useId)
    || !validLessonIdList(echo.consultedLessonIds) || !validDate(echo.usedAt) || !validDigest(echo.attributionMac)) return false;
  const snapshot = snapshots.find((item) => item.snapshotId === echo.snapshotId && item.snapshotDigest === echo.snapshotDigest);
  const body = without(echo as RecallUseEcho, "attributionMac");
  return !!snapshot && echo.consultedLessonIds.every((lessonId) => snapshot.lessons.some((lesson) => lesson.lessonId === lessonId))
    && constantTimeEqual(echo.attributionMac, mac(body, secret));
}

export function isRivalryCapsule(value: unknown, snapshots: PromotedRecallSnapshot[], secret: string): value is RivalryCapsule {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const capsule = value as Record<string, unknown>;
  if (!exactKeys(capsule, ["schema", "capsuleId", "experimentId", "controlArmId", "snapshotId", "snapshotDigest", "createdAt", "lineageMac"])
    || capsule.schema !== RIVALRY_CAPSULE_SCHEMA || !validId(capsule.capsuleId) || !validId(capsule.experimentId)
    || !validId(capsule.controlArmId) || capsule.experimentId === capsule.controlArmId || !validId(capsule.snapshotId)
    || !validDigest(capsule.snapshotDigest) || !validDate(capsule.createdAt) || !validDigest(capsule.lineageMac)) return false;
  const body = without(capsule as RivalryCapsule, "lineageMac");
  return snapshots.some((snapshot) => snapshot.snapshotId === capsule.snapshotId && snapshot.snapshotDigest === capsule.snapshotDigest)
    && constantTimeEqual(capsule.lineageMac, mac(body, secret));
}
