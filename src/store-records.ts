import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeGraphifyExport } from "./integrations.js";
import {
  countBy,
  dedupeById,
  normalizeStoredMemory
} from "./persistence.js";
import { collectPipelineSnapshot } from "./pipeline.js";
import type { StoreContext } from "./store-context.js";
import { embeddingVersionFor } from "./store-retrieval.js";
import { type AgentMemory } from "./types.js";

// Operations borrow only these capabilities; lock scopes stay inside their original bodies.
type Context = Pick<StoreContext, "appendLineSynced" | "atomicWrite" | "candidateErrorPath" | "config" | "fsyncDir" | "list" | "listSessions" | "memoryPath" | "parseLines" | "promotedGenerationPath" | "promotedPath" | "quarantineLines" | "readMemories" | "readText" | "withLock" | "writePromotedSidecar">;

export async function list(this: Context, limit?: number): Promise<AgentMemory[]> {
  const memories = (await this.readMemories(this.memoryPath, "memories.jsonl"))
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

  return typeof limit === "number" ? memories.slice(0, limit) : memories;
}

// P6: parse + read-normalize memory rows. Unrecoverable rows (no id / no timestamp) are quarantined
// with a reason instead of crashing every list/search/stats consumer — same S2 contract as corrupt
// lines: the raw row is preserved in corrupt-lines.jsonl, so a later rewrite may safely drop it.
export async function readMemories(this: Context, path: string, sourceFile: string): Promise<AgentMemory[]> {
  const rows = await this.parseLines(await this.readText(path), sourceFile);
  const memories: AgentMemory[] = [];
  const rejected: { line: string; reason: string }[] = [];
  for (const raw of rows) {
    const result = normalizeStoredMemory(raw);
    // Discriminate on `id` (a rejection never has one): the modern branch spreads `...raw`, so a
    // stored row that happens to carry a stray `reason` field must not be misread as a rejection.
    if ("id" in result) memories.push(result);
    else rejected.push({ line: JSON.stringify(raw), reason: result.reason });
  }
  if (rejected.length) await this.quarantineLines(sourceFile, rejected);
  return memories;
}

// A4-T01: refresh the promoted-only sidecar after a memories.jsonl write. Best-effort: the store jsonl
// is the source of truth and listPromoted's freshness check falls back to it, so a sidecar write
// failure only forfeits the cache (a full parse next recall), never correctness. Callers pass the exact
// list they just wrote; ordering is irrelevant (search re-sorts).
export async function writePromotedSidecar(this: Context, memories: AgentMemory[], generation: string): Promise<void> {
  try {
    const promoted = memories.filter((memory) => memory.state === "promoted");
    await this.atomicWrite(this.promotedPath, promoted.map((memory) => JSON.stringify(memory)).join("\n") + (promoted.length ? "\n" : ""));
    await this.atomicWrite(this.promotedGenerationPath, JSON.stringify({ status: "committed", generation }));
    await this.fsyncDir(dirname(this.promotedGenerationPath));
  } catch (error: any) {
    // P7: every caller holds withLock, and logMirrorError → logStoreError re-enters that
    // non-reentrant lock — the committed store write then stalls ~30s until the poller steals its
    // own lock, breaking exclusivity. Same S3 rule as quarantineLines: append lock-free (the held
    // lock already ensured dataDir) and swallow the append's own failure — diagnostics only.
    const row = JSON.stringify({ kind: "failure", type: "mirror", memoryId: "promoted-sidecar", message: error?.message ?? String(error), occurredAt: new Date().toISOString() }) + "\n";
    await appendFile(this.candidateErrorPath, row, "utf8").catch(() => undefined);
  }
}

export async function appendMemory(this: Context, memory: AgentMemory): Promise<void> {
  // A7-T02: one-line durable append. The old whole-file read + id-dup check + full rewrite added
  // nothing — ids carry a randomUUID so the dup guard could never fire (S6), list() re-sorts by
  // occurredAt on read, and writeMemories dedupes on any later rewrite. The promoted sidecar
  // (A4-T01) is NOT touched here: MemoryInput.state is candidate|validated only (types.ts trust
  // invariant 1), so appendMemory never creates a promoted row. Promotion runs solely through
  // transitionMemory → writeMemories, which rebuilds the whole sidecar; any future create-as-
  // promoted path must go through that rebuild, not a partial append onto a possibly-stale sidecar.
  await this.withLock(() => this.appendLineSynced(this.memoryPath, JSON.stringify(memory) + "\n"));
}

// Lock-free serialization. Only callers already inside withLock (S3 read-modify-write cycles) call
// this. withLock guarantees dataDir.
export async function writeMemories(this: Context, memories: AgentMemory[]): Promise<void> {
  const deduped = dedupeById(memories);
  const generation = randomUUID();
  // Invalidate the old sidecar before rewriting the source. A crash anywhere before the matching
  // committed marker forces listPromoted to parse the source of truth regardless of mtime.
  await this.atomicWrite(this.promotedGenerationPath, JSON.stringify({ status: "pending", generation }));
  await this.atomicWrite(this.memoryPath, deduped.slice().reverse().map((item) => JSON.stringify(item)).join("\n") + "\n");
  await this.writePromotedSidecar(deduped, generation); // A4-T01: keep the recall sidecar in step with the store.
}

export async function stats(this: Context): Promise<Record<string, unknown>> {
  const memories = await this.list();
  const sessions = await this.listSessions();
  return {
    count: memories.length,
    sessions: sessions.length,
    activeSessions: sessions.filter((session) => session.status === "active").length,
    dataDir: this.config.dataDir,
    obsidianVault: this.config.obsidianVault ?? null,
    graphifyDir: this.config.graphifyDir,
    embeddingModel: this.config.embedModel,
    // A4-T04/A4-T08: promoted rows the recall path silently drops for embedding-VERSION drift (model
    // swap or text-shape bump) — a change that empties recall shows here instead of an empty store.
    embeddingMismatch: memories.filter((memory) => memory.state === "promoted" && memory.embeddingVersion !== embeddingVersionFor(this.config.embedModel)).length,
    byKind: countBy(memories.map((memory) => memory.kind)),
    byProject: countBy(memories.map((memory) => memory.project)),
    byHarness: countBy(memories.map((memory) => memory.harness)),
    byImportance: countBy(memories.map((memory) => memory.importance)),
    byState: countBy(memories.map((memory) => memory.state)),
    byTag: countBy(memories.flatMap((memory) => memory.tags)),
    // T11: the SAME read-only snapshot the status CLI header derives (shared collectPipelineSnapshot),
    // so memory_stats and `npm run status` can never disagree on backlog/error counts.
    pipeline: await collectPipelineSnapshot(this.config.dataDir)
  };
}

export async function exportGraph(this: Context): Promise<string> {
  return writeGraphifyExport(this.config, await this.list());
}
