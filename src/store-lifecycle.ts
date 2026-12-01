import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { graphExportPath, repoMemoryNotePath, rewriteMirrorNotes, writeObsidianNote, writeRepoMemoryNote } from "./integrations.js";
import { embedText } from "./ollama.js";
import {
  allowedTransitions,
  normalizeStoredCandidate
} from "./persistence.js";
import type { StoreContext } from "./store-context.js";
import { embeddingVersionFor } from "./store-retrieval.js";
import { memorySearchText, normalizeTags, slugify } from "./text.js";
import { type AgentMemory, type FailureInput, type FailureMemory, type MemoryCandidate, type MemoryInput, type MemoryRecordState } from "./types.js";

// Operations borrow only these capabilities; lock scopes stay inside their original bodies.
type Context = Pick<StoreContext, "appendMemory" | "atomicWrite" | "candidatePath" | "clearCandidateClaim" | "config" | "exportGraph" | "list" | "logMirrorError" | "logStoreError" | "readJsonLines" | "refreshMirrors" | "remember" | "withLock" | "writeMemories">;

// A3-T04: `opts.embedding` lets a caller that already embedded this exact record (extractFromCheckpoint's
// conflict-gate embed) hand the vector in instead of paying a second identical embed. It MUST be built
// from memorySearchText(<the same normalized input>) or a future cosine gate compares mismatched text
// ([[embedding-comparison-needs-matching-builder-text]]). `opts.skipGraphExport` defers the full-store
// graphify re-serialize when the caller batches many remember()s and exports once at the end.
export async function remember(this: Context, input: MemoryInput, opts: { embedding?: number[]; skipGraphExport?: boolean } = {}): Promise<{ memory: AgentMemory; obsidianPath?: string; graphPath?: string }> {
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

export async function record(this: Context, input: FailureInput): Promise<{ memory: FailureMemory; obsidianPath?: string; graphPath?: string }> {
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

export async function listCandidates(this: Context, options: { state?: MemoryRecordState; limit?: number } = {}): Promise<MemoryCandidate[]> {
  const candidates = (await this.readJsonLines(this.candidatePath, "candidates.jsonl"))
    .map((raw) => normalizeStoredCandidate(raw))
    .filter((candidate): candidate is MemoryCandidate => candidate !== undefined)
    .filter((candidate) => !options.state || candidate.state === options.state)
    .sort((a, b) => b.extractedAt.localeCompare(a.extractedAt));

  return typeof options.limit === "number" ? candidates.slice(0, options.limit) : candidates;
}

// C2: claim a gate-failed candidate (one with no memoryId) under lock, create one `validated`
// memory outside the lock, then replace the claim with the real memoryId + state.
export async function acceptCandidate(this: Context, candidateId: string, reason: string): Promise<{ candidate?: MemoryCandidate; memory?: AgentMemory; graphPath: string }> {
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
export async function rejectCandidate(this: Context, candidateId: string, reason: string): Promise<{ candidate?: MemoryCandidate }> {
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

export async function clearCandidateClaim(this: Context, candidateId: string, claimId: string): Promise<void> {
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

export async function transitionMemory(this: Context, id: string, state: MemoryRecordState, reason: string): Promise<{ memory?: AgentMemory; graphPath: string }> {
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
export async function refreshMirrors(this: Context, memories: AgentMemory[]): Promise<void> {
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
export async function logMirrorError(this: Context, memoryId: string, error: any): Promise<void> {
  await this.logStoreError({ kind: "failure", type: "mirror", memoryId, message: error?.message ?? String(error) });
}

// A2-T04: apply the "contradicted" archive stamp inside one lock by re-reading the live store, so
// the slow extraction loop's stale snapshot cannot roll back concurrent promote/usefulness/new-memory
// writes. Mirrors markSuccessfulUse's read-modify-write-then-refresh shape.
export async function markContradicted(this: Context, ids: Set<string>): Promise<void> {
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
export async function stampCandidateValidated(this: Context, candidateId: string, memoryId: string): Promise<void> {
  await this.withLock(async () => {
    const rows = await this.readJsonLines(this.candidatePath, "candidates.jsonl");
    const next = rows.map((row) => (row.id === candidateId ? { ...(row as unknown as MemoryCandidate), state: "validated", memoryId } : row));
    await this.atomicWrite(this.candidatePath, next.map((row) => JSON.stringify(row)).join("\n") + "\n");
  });
}

export async function markSuccessfulUse(this: Context, memoryIds: string[]): Promise<number> {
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
