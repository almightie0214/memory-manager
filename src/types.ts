// Single source of truth for memory kinds — both the zod enum (index.ts) and the extraction
// classifier (store.ts) derive from this so a new kind can never drift out of one of them.
export const memoryKinds = [
  "failure",
  "preference",
  "workflow",
  "decision",
  "fact",
  "insight",
  "pattern",
  "project",
  "user",
  "tool",
  "session"
] as const;

export type MemoryKind = (typeof memoryKinds)[number];

export type MemoryImportance = "low" | "medium" | "high" | "critical";

// Single source of truth for the 5-state trust lifecycle. normalizeState (store.ts) checks membership
// against this so an unknown state string falls back to candidate instead of minting a stuck record.
export const memoryRecordStates = ["candidate", "validated", "promoted", "deprecated", "superseded"] as const;
export type MemoryRecordState = (typeof memoryRecordStates)[number];

export type MemoryInput = {
  title: string;
  summary?: string;
  content?: string;
  context?: string;
  kind?: MemoryKind;
  lesson?: string;
  action?: string;
  evidence?: string;
  related?: string[];
  project?: string;
  harness?: string;
  tags?: string[];
  importance?: MemoryImportance;
  source?: string;
  // Trust invariant 1: internal callers may only mint candidate/validated. promoted is reachable
  // solely through transitionMemory, so the input types deny it structurally.
  state?: Extract<MemoryRecordState, "candidate" | "validated">;
  occurredAt?: string;
  repoDir?: string;
};

export type AgentMemory = Required<Omit<MemoryInput, "summary" | "content" | "context" | "kind" | "lesson" | "action" | "evidence" | "related" | "project" | "harness" | "tags" | "importance" | "source" | "state" | "repoDir">> & {
  id: string;
  kind: MemoryKind;
  summary: string;
  content: string;
  context: string;
  lesson: string;
  action: string;
  evidence: string;
  related: string[];
  project: string;
  harness: string;
  tags: string[];
  importance: MemoryImportance;
  source: string;
  state: MemoryRecordState;
  usefulness: number;
  archiveCandidate: boolean;
  archiveReason: string;
  archiveCandidateAt?: string;
  correctionNote?: string;
  repoNotePath?: string;
  createdAt: string;
  updatedAt: string;
  embeddingModel: string;
  embeddingVersion: string;
  embeddingDim: number;
  embedding: number[];
};

// A7-T08: identical to MemoryImportance — alias rather than duplicate the literal union.
export type FailureSeverity = MemoryImportance;

export type FailureInput = {
  title?: string;
  summary?: string;
  task?: string;
  symptom?: string;
  rootCause?: string;
  failedAssumption?: string;
  missingContext?: string;
  missingRule?: string;
  missingTest?: string;
  preventionRule?: string;
  verification?: string;
  affectedFiles?: string[];
  context?: string;
  mistake?: string;
  correction?: string;
  prevention?: string;
  project?: string;
  harness?: string;
  tags?: string[];
  severity?: FailureSeverity;
  source?: string;
  state?: Extract<MemoryRecordState, "candidate" | "validated">;
  occurredAt?: string;
  repoDir?: string;
};

export type FailureMemory = AgentMemory & {
  kind: "failure";
};

export type RetrievalMode = "dense" | "hybrid-rrf" | "hybrid-rrf-mmr";

export type RetrievalOptions = {
  retrievalMode?: RetrievalMode;
  rrfK?: number;
  mmrLambda?: number;
  /** Fused candidate budget for MMR, raised to at least limit; defaults to 50. */
  mmrCandidates?: number;
};

export type SearchOptions = RetrievalOptions & {
  limit?: number;
  project?: string;
  harness?: string;
  tags?: string[];
  kinds?: MemoryKind[];
  minScore?: number;
  queryEmbedding?: number[];
};

export type SearchResult = {
  memory: AgentMemory;
  // `score` is raw cosine; `rankScore` is score × boostFactor and orders dense results.
  // Hybrid uses fusedScore; MMR returns greedy selection order (mmrScore is step-local).
  score: number;
  rankScore: number;
  /** Hybrid telemetry never changes score or the legacy cosine-derived rankScore. */
  lexicalScore?: number;
  fusedScore?: number;
  mmrScore?: number;
  retrievalMode?: RetrievalMode;
};

export type GraphNode = {
  id: string;
  label: string;
  type: string;
  source_file?: string;
  source_location?: string;
  properties?: Record<string, unknown>;
};

export type GraphEdge = {
  source: string;
  target: string;
  relation: string;
  confidence: "EXTRACTED" | "INFERRED" | "AMBIGUOUS";
  confidence_score: number;
};

export type GraphExpansion = {
  memory: AgentMemory;
  score: number;
  paths: string[];
};

export type MemoryGraph = {
  nodes: GraphNode[];
  links: GraphEdge[];
};

export type TaskSession = {
  id: string;
  task: string;
  project: string;
  harness: string;
  tags: string[];
  startedAt: string;
  finishedAt?: string;
  status: "active" | "completed" | "failed" | "abandoned";
  recalledMemoryIds: string[];
  notes: string[];
};

export type CandidateStability = "low" | "medium" | "high";
export type CandidateConfidence = "low" | "medium" | "high";
export type CandidateSpecificity = "vague" | "general" | "specific";

export type MemoryCandidate = {
  id: string;
  state: MemoryRecordState;
  // C1: set once a memory is created from this candidate (extraction validation or accept_candidate).
  // Absent ⇒ gate-failed candidate, rescuable via accept_candidate.
  memoryId?: string;
  title: string;
  summary: string;
  // P9: project (derived from the extraction window's cwd), harness, and classified kind carried
  // into the candidate and any memory created from it.
  kind: MemoryKind;
  project: string;
  harness: string;
  futureUse: string;
  stability: CandidateStability;
  confidence: CandidateConfidence;
  specificity: CandidateSpecificity;
  ephemeral: boolean;
  evidence: {
    text: string;
    checkpointId: string;
    eventIds: string[];
    windowStart: string;
    windowEnd: string;
  };
  extractedAt: string;
  extractorModel: string;
  // reject_candidate audit trail: why this gate-failed candidate was retired as noise.
  rejectedReason?: string;
  rejectedAt?: string;
};
