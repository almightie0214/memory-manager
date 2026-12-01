import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createCheckpoint } from "./checkpoints.js";
import { graphExportPath } from "./integrations.js";
import {
  dedupeById,
  normalizeStoredSession
} from "./persistence.js";
import { sanitizeEventPayload } from "./sanitize.js";
import {
  planRecallRegistration,
  selectActiveSession
} from "./store-attribution.js";
import type { StoreContext } from "./store-context.js";
import { normalizeTags } from "./text.js";
import { type AgentMemory, type SearchResult, type TaskSession } from "./types.js";

// Operations borrow only these capabilities; lock scopes stay inside their original bodies.
type Context = Pick<StoreContext, "appendLineSynced" | "appendSession" | "atomicWrite" | "checkpointPath" | "config" | "drainPending" | "entryDrainDeadline" | "listSessions" | "markSuccessfulUse" | "parseLines" | "rawEventPath" | "readText" | "remember" | "search" | "sessionPath" | "syncFileIfExists" | "withLock" | "writeSessions">;

export async function startTask(this: Context, input: { task: string; project?: string; harness?: string; tags?: string[]; limit?: number }): Promise<{ session: TaskSession; memories: SearchResult[] }> {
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

export async function finishTask(this: Context, input: {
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

export async function listSessions(this: Context, limit?: number): Promise<TaskSession[]> {
  const sessions = (await this.parseLines(await this.readText(this.sessionPath), "sessions.jsonl"))
    .map((raw) => normalizeStoredSession(raw))
    .filter((session): session is TaskSession => session !== undefined)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  return typeof limit === "number" ? sessions.slice(0, limit) : sessions;
}

export async function appendSession(this: Context, session: TaskSession): Promise<void> {
  // A7-T02: one-line durable append; listSessions() re-sorts by startedAt on read and
  // writeSessions dedupes by id on any later rewrite, so the read + never-firing dup check + full
  // rewrite added nothing (S6, same rationale as appendMemory). fsync'd to keep crash-safe session
  // state (an AGENTS.md non-negotiable).
  await this.withLock(() => this.appendLineSynced(this.sessionPath, JSON.stringify(session) + "\n"));
}

// Q3/F3: begin_turn is session-less by design (start_task is the only session creator, per R4), but
// its recalled ids must still be creditable when an agent-owned session is open. Union them into the
// active session matching project+harness, preferring an exact task match and falling back to the
// newest (listSessions is newest-first) — the SAME tiebreaker finishTask.findSession uses, so both
// ends agree on which session gets credited. No matching session → no-op: hook-only injection has no
// usefulness signal by design, and we never create a session here.
export async function registerRecalls(this: Context, memoryIds: string[], scope: { task?: string; project?: string; harness?: string }): Promise<void> {
  if (memoryIds.length === 0) return;
  // S3: read-modify-write of the session stays inside one lock (writeSessions is lock-free).
  await this.withLock(async () => {
    const sessions = await this.listSessions();
    const plan = planRecallRegistration(sessions, memoryIds, scope);
    if (plan) await this.writeSessions(plan.sessions);
  });
}

// Lock-free session serialization — only caller (finishTask) writes inside its own lock.
export async function writeSessions(this: Context, sessions: TaskSession[]): Promise<void> {
  await this.atomicWrite(this.sessionPath, dedupeById(sessions).reverse().map((item) => JSON.stringify(item)).join("\n") + "\n");
}
