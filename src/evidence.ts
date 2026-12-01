import { readFile, stat } from "node:fs/promises";
import { sanitizeEventPayload } from "./sanitize.js";

export const LEARNING_EVIDENCE_SCHEMA = "memory-manager.learning-evidence/v1";
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_PACKETS = 1_000;
const MAX_ID_CHARS = 200;
const MAX_PRODUCER_CHARS = 100;
const MAX_PROJECT_CHARS = 200;
const MAX_TEXT_CHARS = 4_000;
const LEARNING_EVIDENCE_FIELDS = new Set([
  "schema",
  "id",
  "producer",
  "occurredAt",
  "project",
  "task",
  "summary",
  "evidence"
]);

export type LearningEvidencePacketV1 = {
  schema: typeof LEARNING_EVIDENCE_SCHEMA;
  id: string;
  producer: string;
  occurredAt: string;
  project: string;
  task?: string;
  summary?: string;
  evidence: Record<string, unknown> | unknown[];
};

export type EvidenceIngestResult = {
  packets: number;
  stored: number;
  duplicates: number;
};

export type ImportedEventStore = {
  appendImportedEvents(
    events: Record<string, unknown>[]
  ): Promise<{ stored: number; duplicates: number }>;
};

export function isLearningEvidencePacketV1(value: unknown): value is LearningEvidencePacketV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const packet = value as Record<string, unknown>;
  if (Object.keys(packet).some((key) => !LEARNING_EVIDENCE_FIELDS.has(key))) return false;
  if (packet.schema !== LEARNING_EVIDENCE_SCHEMA) return false;
  if (
    typeof packet.id !== "string" ||
    packet.id.length > MAX_ID_CHARS ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(packet.id)
  ) return false;
  if (
    typeof packet.producer !== "string" ||
    packet.producer.length > MAX_PRODUCER_CHARS ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(packet.producer)
  ) return false;
  if (
    typeof packet.project !== "string" ||
    !packet.project.trim() ||
    packet.project.length > MAX_PROJECT_CHARS
  ) return false;
  if (
    typeof packet.occurredAt !== "string" ||
    !Number.isFinite(Date.parse(packet.occurredAt))
  ) return false;
  if (
    packet.task !== undefined &&
    (typeof packet.task !== "string" || !packet.task.trim() || packet.task.length > MAX_TEXT_CHARS)
  ) return false;
  if (
    packet.summary !== undefined &&
    (typeof packet.summary !== "string" || !packet.summary.trim() || packet.summary.length > MAX_TEXT_CHARS)
  ) return false;
  if (
    !packet.evidence ||
    typeof packet.evidence !== "object" ||
    (Array.isArray(packet.evidence)
      ? packet.evidence.length === 0
      : Object.keys(packet.evidence as Record<string, unknown>).length === 0)
  ) return false;
  return true;
}

export function parseLearningEvidenceJsonl(text: string): LearningEvidencePacketV1[] {
  const packets: LearningEvidencePacketV1[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`line ${index + 1}: invalid JSON`);
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as Record<string, unknown>).schema !== LEARNING_EVIDENCE_SCHEMA
    ) {
      throw new Error(`line ${index + 1}: unsupported schema`);
    }
    if (!isLearningEvidencePacketV1(parsed)) {
      throw new Error(`line ${index + 1}: invalid learning evidence packet`);
    }
    const identity = `${parsed.producer}\0${parsed.id}`;
    if (seen.has(identity)) {
      throw new Error(`line ${index + 1}: duplicate id in source`);
    }
    seen.add(identity);
    packets.push(parsed);
    if (packets.length > MAX_PACKETS) {
      throw new Error(`source exceeds ${MAX_PACKETS} packets`);
    }
  }
  if (packets.length === 0) throw new Error("source contains no learning evidence packets");
  return packets;
}

export function learningEvidenceEvent(
  packet: LearningEvidencePacketV1
): Record<string, unknown> {
  const payload = sanitizeEventPayload(packet);
  if (!isLearningEvidencePacketV1(payload)) {
    throw new Error(`learning evidence packet exceeds the storable payload shape: ${packet.producer}/${packet.id}`);
  }
  return {
    id: `evidence:${packet.producer}:${packet.id}`,
    event: "LearningEvidence",
    receivedAt: new Date(packet.occurredAt).toISOString(),
    harness: `evidence:${packet.producer}:${packet.project}`,
    payload
  };
}

export async function ingestLearningEvidenceFile(
  path: string,
  store: ImportedEventStore
): Promise<EvidenceIngestResult> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`evidence source is not a file: ${path}`);
  if (info.size > MAX_SOURCE_BYTES) {
    throw new Error(`evidence source exceeds ${MAX_SOURCE_BYTES} bytes`);
  }
  const packets = parseLearningEvidenceJsonl(await readFile(path, "utf8"));
  const result = await store.appendImportedEvents(
    packets.map(learningEvidenceEvent)
  );
  return { packets: packets.length, ...result };
}
