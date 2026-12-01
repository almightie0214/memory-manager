import {
  memoryKinds,
  type AgentMemory,
  type MemoryCandidate,
  type MemoryRecordState,
  type TaskSession,
} from "./types.js";
import { normalizeTags } from "./text.js";
import { normalizeState } from "./extraction.js";

// T3 (design plan §6 주요 인터페이스): optional absolute wall-clock deadline for one store operation.
// The hook passes it so a contended/stale .write.lock can never hold a fail-open caller past its
// budget; a lock miss throws with code STORE_LOCK_TIMEOUT. T4 reuses this shape for drain budgets.
export type OperationBudget = { deadlineAt?: number };

export const STORE_LOCK_TIMEOUT = "STORE_LOCK_TIMEOUT";

// P6: read-normalize a stored memory row. The modern branch used to spread `...raw` untouched, so a
// syntactically-valid row missing occurredAt/tags crashed list()'s sort or a tag/related consumer.
// Recoverable gaps get safe defaults; a row with no id or no recoverable timestamp is unaddressable/
// unsortable ⇒ returned as a rejection reason for the caller to quarantine (raw line preserved).
export function normalizeStoredMemory(raw: any): AgentMemory | { reason: string } {
  if (!raw || typeof raw.id !== "string" || !raw.id) return { reason: "missing id" };
  const occurredAt = [raw.occurredAt, raw.createdAt, raw.updatedAt].find((value: unknown) => typeof value === "string" && value);
  if (!occurredAt) return { reason: "no recoverable timestamp (occurredAt/createdAt/updatedAt)" };
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : occurredAt;
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : occurredAt;
  // A non-array embedding is dropped and its dim forced to 0 so search's dim filter excludes the row
  // instead of feeding garbage into cosineSimilarity.
  const embedding = Array.isArray(raw.embedding) ? raw.embedding : undefined;
  const embeddingDim = embedding ? raw.embeddingDim ?? embedding.length : 0;
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((tag: unknown) => typeof tag === "string") : [];

  if (raw.kind) {
    return {
      ...raw,
      kind: (memoryKinds as readonly string[]).includes(raw.kind) ? raw.kind : "insight",
      tags: normalizeTags(tags),
      related: Array.isArray(raw.related) ? raw.related : [],
      occurredAt,
      createdAt,
      updatedAt,
      // Trust invariant 1/2: a row missing a state defaults to candidate, not the highest-trust
      // promoted — promotion is reachable only through transitionMemory's single gate.
      state: normalizeState(String(raw.state ?? "candidate")),
      usefulness: raw.usefulness ?? 0,
      archiveCandidate: raw.archiveCandidate ?? false,
      archiveReason: raw.archiveReason ?? "",
      embeddingVersion: raw.embeddingVersion ?? raw.embeddingModel ?? "unknown",
      embeddingDim,
      embedding
    } as AgentMemory;
  }

  return {
    id: raw.id,
    kind: "failure",
    title: raw.title,
    summary: raw.summary,
    content: raw.mistake ?? "",
    context: raw.context ?? "",
    lesson: raw.correction ?? "",
    action: raw.prevention ?? raw.correction ?? "",
    evidence: raw.mistake ?? "",
    related: [],
    project: raw.project ?? "unknown-project",
    harness: raw.harness ?? "unknown-harness",
    tags: normalizeTags([...tags, "failure"]),
    importance: raw.severity ?? "medium",
    source: raw.source ?? "agent-report",
    // Legacy failure-shaped rows (no kind) get the same safe default: honor an explicit state, else
    // candidate. No implicit promoted grandfathering — the trust gate's default is its lowest state.
    state: normalizeState(String(raw.state ?? "candidate")),
    usefulness: raw.usefulness ?? 0,
    archiveCandidate: raw.archiveCandidate ?? false,
    archiveReason: raw.archiveReason ?? "",
    occurredAt,
    createdAt,
    updatedAt,
    embeddingModel: raw.embeddingModel,
    embeddingVersion: raw.embeddingVersion ?? raw.embeddingModel ?? "unknown",
    embeddingDim,
    embedding
  };
}

const sessionStatuses = new Set<TaskSession["status"]>([
  "active",
  "completed",
  "failed",
  "abandoned",
]);

export function normalizeStoredSession(raw: any): TaskSession | undefined {
  if (!raw || typeof raw.id !== "string") return undefined;
  return {
    id: raw.id,
    task: typeof raw.task === "string" ? raw.task : "",
    project:
      typeof raw.project === "string" ? raw.project : "unknown-project",
    harness:
      typeof raw.harness === "string" ? raw.harness : "unknown-harness",
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
    finishedAt:
      typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
    status: sessionStatuses.has(raw.status) ? raw.status : "abandoned",
    recalledMemoryIds: Array.isArray(raw.recalledMemoryIds)
      ? raw.recalledMemoryIds
      : [],
    notes: Array.isArray(raw.notes) ? raw.notes : [],
  };
}

export function normalizeStoredCandidate(
  raw: any
): MemoryCandidate | undefined {
  if (!raw || typeof raw.id !== "string") return undefined;
  return {
    ...raw,
    state: normalizeState(String(raw.state ?? "candidate")),
    extractedAt:
      typeof raw.extractedAt === "string" ? raw.extractedAt : "",
  } as MemoryCandidate;
}

export function dedupeById<T extends { id: string }>(items: T[]): T[] {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

export function serializeLines(
  records: Array<Record<string, unknown>>
): string {
  return records.length
    ? records.map((record) => JSON.stringify(record)).join("\n") + "\n"
    : "";
}

export const allowedTransitions: Record<
  MemoryRecordState,
  MemoryRecordState[]
> = {
  candidate: ["validated", "deprecated"],
  validated: ["promoted", "deprecated"],
  promoted: ["deprecated", "superseded"],
  deprecated: [],
  superseded: [],
};

export function countBy(values: string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((counts, value) => {
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});
}
