import { randomUUID } from "node:crypto";
import { appendFile, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseEchoIds, type MemoryCheckpoint } from "./checkpoints.js";
import { knowledgeIndexPath, projectKey, readKnowledgeIndex, resolveProjectRoot } from "./knowledge.js";
import type { UsageLabelRecord } from "./label-export.js";
import {
  classifyKnowledgeEcho,
  collectInjectionEvidence,
  buildUsageLabel as makeUsageLabel,
  planEchoCredit,
  resolveInjectionSet,
  type InjectionWindow
} from "./store-attribution.js";
import type { StoreContext, StoreErrorRow } from "./store-context.js";

// Operations borrow only these capabilities; lock scopes stay inside their original bodies.
type Context = Pick<StoreContext, "appendRawEvent" | "appendUsageLabels" | "buildUsageLabel" | "config" | "discardEchoFiles" | "exportGraph" | "logStoreError" | "markSuccessfulUse" | "rawEventArchivePath" | "rawEventPath" | "readEchoFile" | "readJsonLines" | "readWithArchive" | "recordKnowledgeEcho" | "updateKnowledgeIndex" | "usageLabelPath" | "withLock">;

// H3-H5 + R7-E2/E3: when a hook_stop checkpoint advances, resolve the injections it is entitled to
// speak for (its "resolved set"), then credit their echo channels' union once. Two channels: Channel A
// (R6) the Stop payload's { usedMemoryIds, sessionOutcome } — counted only on explicit
// sessionOutcome:"success"; Channel B (R7) the file echoes a driverless worker appends to
// <dataDir>/echo/<nonce>. Credit = (fileEcho ∪ payloadEcho) ∩ (union of the resolved set's
// injectedMemoryIds, live+archive) fed to the existing markSuccessfulUse — no new counters (H4). The
// intersection is the session-recalledMemoryIds equivalent for the hook path.
//
// R7-E2 nonce-first binding ladder (resolveInjectionSet): parallel waves break the Stop-to-Stop
// temporal window — two interleaved sessions on the same harness+cwd would cross-bind. So a Stop
// resolves its injections by explicit key first: (1) recallPointer echoed back as opaque bytes (MM
// extracts the nonce), (2) a shared harness sessionId stamped on the evidence, and only (3) — when the
// Stop carries neither key — the temporal Stop-to-Stop window (serial-sessions assumption). Rung 1/2
// scope credit AND veto to exactly this session's set, so no cross-credit/cross-veto across a wave.
//
// E3 (control-plane veto): sessionOutcome:"error" credits nothing AND deletes THIS resolved set's
// echo+context files uncredited (logged) — a corroborated error beats the worker's self-report; its
// blast radius is exactly the resolved set. Absent sessionOutcome, the file echo stands on its own.
//
// E2 lifecycle: credit, THEN delete each consumed nonce's echo+context file. A resolved nonce whose
// echo file is NOT written yet is left pending — a multi-Stop harness (Claude fires Stop per turn) may
// resolve the same nonce repeatedly before the worker echoes; a nonce is only ever consumed by echo
// processing, veto, or TTL. A crash between credit and delete re-runs this marker on the next drain and
// can double-credit once — accepted over losing an honest echo (per
// [[drain-credit-side-effects-inherit-crash-window]]). Best-effort/non-throwing: a failure is logged
// but never reverts the offset advance.
export async function creditWindowEcho(this: Context, checkpoint: MemoryCheckpoint, checkpoints: MemoryCheckpoint[], index: number): Promise<void> {
  try {
    const p = (checkpoint.payload && typeof checkpoint.payload === "object") ? (checkpoint.payload as Record<string, unknown>) : {};
    const sessionOutcome = p.sessionOutcome;
    // Channel A: R6 payload echo counts only on explicit success (an absent/other outcome stays silent).
    const payloadEcho = sessionOutcome === "success" && Array.isArray(p.usedMemoryIds)
      ? (p.usedMemoryIds.filter((id) => typeof id === "string") as string[])
      : [];

    // A4-T02: live-first. This Stop's injection evidence is temporally recent (it precedes the Stop),
    // so it is almost always still in the live log. Reading the (append-only) archive on every hook_stop
    // marker is the full-parse cost [[rotation-must-respect-consumer-offset-not-just-its-own]] rejects for
    // the sibling extraction path — and pruneArchives keeps the archive bounded, not zero, so the read
    // grew unbounded. Fall back to live+archive only when a keyed Stop's named injection isn't fully in
    // live (rotation may have moved it). Rung 1 (recallPointer) names an EXACT nonce set, so EVERY nonce
    // must resolve in live before we skip the archive — a single rotated-out sibling of a multi-nonce
    // pointer must still trigger the fallback, not be silently dropped. Rung 2 (sessionId) can't enumerate
    // its injections, so fall back only when the session names nothing in live at all (its per-turn
    // injections are credited while fresh, before rotation). A keyless rung-3 Stop names no key to miss and
    // its window is the recent tail, so it never pays the archive read — this removes the per-hook_stop
    // full-archive parse for the relay bookkeeping-Stop flood. Each MemoryInjection names the echo nonce +
    // context path it owns (R7-E1); the resolved set below picks which this Stop may consume.
    const { matches, keyed, requiredNonces } = resolveInjectionSet(p, checkpoint, checkpoints, index);
    let events = await this.readJsonLines(this.rawEventPath, "hook-events.jsonl");
    let needFallback = false;
    if (requiredNonces) {
      const liveNonces = new Set(events.filter((e) => e.event === "MemoryInjection" && typeof e.echoNonce === "string").map((e) => e.echoNonce as string));
      needFallback = [...requiredNonces].some((nonce) => !liveNonces.has(nonce));
    } else if (keyed) {
      needFallback = !events.some((event) => event.event === "MemoryInjection" && matches(event));
    }
    if (needFallback) {
      events = await this.readWithArchive(this.rawEventPath, this.rawEventArchivePath, "hook-events.jsonl");
    }
    const caseInsensitivePaths = process.platform === "win32";
    const attribution = collectInjectionEvidence(events, matches, caseInsensitivePaths);
    const knManifestByCwd = new Map(
      attribution.knowledgeManifests.map(({ cwd, paths }) => [cwd, paths])
    );
    const windowNonces = attribution.windows;

    // E3: a corroborated error vetoes the resolved set — credit nothing, delete its echo+context files
    // uncredited (logged). The worker may have honestly echoed, but the driver says the session failed.
    // T8/P9: the veto is itself durable signal — record each nonce (outcome "error", whatever it
    // echoed) BEFORE the discard so offline label export still sees the vetoed set after deletion.
    if (sessionOutcome === "error") {
      const labels: UsageLabelRecord[] = [];
      for (const wn of windowNonces) labels.push(this.buildUsageLabel(wn, (await this.readEchoFile(wn.nonce)) ?? [], "error"));
      await this.appendUsageLabels(labels);
      for (const { nonce } of windowNonces) await this.discardEchoFiles(nonce, true);
      return;
    }

    // E2: union file echo ∪ payload echo, gate on the resolved set's injected evidence, one
    // markSuccessfulUse. Only nonces whose echo file EXISTS are consumed (deleted) — a resolved nonce
    // with no echo yet is left pending for a later Stop or the TTL sweep (multi-Stop harness).
    const consumable: { nonce: string; cwd?: string; sessionId?: string; served: string[]; echoed: string[] }[] = [];
    const fileEchoes: string[][] = [];
    const knEchoedByCwd = new Map<string, Set<string>>();
    for (const wn of windowNonces) {
      const ids = await this.readEchoFile(wn.nonce);
      if (ids === null) continue; // echo not written yet → leave pending, do not delete its context file
      fileEchoes.push(ids);
      if (wn.cwd) {
        const echoed = planEchoCredit([], [], [ids], caseInsensitivePaths).echoedKnowledgeIds;
        const accumulated = knEchoedByCwd.get(wn.cwd) ?? new Set<string>();
        for (const id of echoed) accumulated.add(id);
        knEchoedByCwd.set(wn.cwd, accumulated);
      }
      consumable.push({ ...wn, echoed: ids });
    }
    // Knowledge entries are NOT memories — `kn:` ids never reach markSuccessfulUse (promotion state
    // untouched); they are classified into useCount/missCount separately below.
    const credited = planEchoCredit(
      attribution.evidenceIds,
      payloadEcho,
      fileEchoes,
      caseInsensitivePaths
    ).creditedMemoryIds;
    if (credited.length) {
      await this.markSuccessfulUse(credited);
      // A7-T03: a usefulness bump changes ranking inputs, so re-serialize the graphify export like the
      // correction path does — best-effort (already inside this try/catch), never fails the credit.
      await this.exportGraph();
    }
    // R11-K3: classify echoed `kn:` paths — manifest ∩ echo → useCount (hit), echo − manifest →
    // missCount (miss) — onto the index named by the injection's cwd. Runs only in this non-error
    // branch: the E3 veto above discards `kn:` classifications with the rest of the resolved set.
    for (const [cwd, echoed] of knEchoedByCwd) {
      const { hits, misses } = classifyKnowledgeEcho(
        knManifestByCwd.get(cwd) ?? [],
        [...echoed]
      );
      await this.recordKnowledgeEcho(cwd, hits, misses);
    }
    // T8/P9: durable usage label appended BEFORE the consumed echo files are deleted, so offline label
    // export can rebuild hit/miss/outcome after a normal drain. A crash between this append and the
    // delete below re-appends a fresh-id record for the same nonce on retry — the exporter dedups by
    // nonce. An append FAILURE throws into the outer catch before any delete, leaving the echo files
    // for a retry (losing the only durable copy of the signal is data loss; the retry's double credit
    // is the same accepted crash-window ceiling).
    await this.appendUsageLabels(consumable.map((wn) => this.buildUsageLabel(wn, wn.echoed, sessionOutcome === "success" ? "success" : null)));
    // credit-then-delete: the crash window between these lines is the accepted double-credit ceiling above.
    for (const { nonce } of consumable) await this.discardEchoFiles(nonce, false);
  } catch (error: any) {
    // A2-T06: the error-logging append is itself best-effort — creditWindowEcho must never throw into
    // runDrain's loop (its own catch would then have to swallow again), so route through the helper.
    await this.logStoreError({ kind: "failure", type: "echo-credit", checkpointId: checkpoint.id, message: error?.message ?? String(error) });
  }
}

// R11-K3: record one session's `kn:` hit/miss classification. Two effects, both observability-only
// (v1 never boosts ranking — no feedback loop before there is data): (1) an R8-style McpRecall log
// event (structurally out of the credit path; O2-filtered from extraction) so hit-vs-miss coverage is
// derivable from the log alone; (2) lock-guarded RMW increments on the index keyed by THIS event's
// cwd. Paths that resolve to no indexed doc are ignored fail-open — a torn/absent index or a stray
// path never fails the drain (the whole call is inside creditWindowEcho's best-effort try/catch).
export async function recordKnowledgeEcho(this: Context, cwd: string, hits: string[], misses: string[]): Promise<void> {
  if (hits.length === 0 && misses.length === 0) return;
  await this.appendRawEvent({
    event: "McpRecall", // NOT MemoryInjection — keeps this out of the echo-credit path and the extraction window (R8-O2).
    tool: "knowledge-echo",
    cwd,
    knowledgeHits: hits,
    knowledgeMisses: misses,
    receivedAt: new Date().toISOString()
  });
  const root = await resolveProjectRoot(cwd);
  if (!root) return; // unresolvable project identity → fail-open (the log stands; no counter lands)
  const indexPath = knowledgeIndexPath(this.config.dataDir, projectKey(root));
  const existing = await readKnowledgeIndex(indexPath);
  const hitSet = new Set(hits);
  const missSet = new Set(misses);
  // Only mutate an existing index that actually holds at least one classified path — never create an
  // empty index file, and never bump a path the index does not know (fail-open).
  if (!existing?.docs.some((doc) => hitSet.has(doc.path) || missSet.has(doc.path))) return;
  await this.updateKnowledgeIndex(indexPath, (index) => ({
    root: index?.root ?? projectKey(root),
    docs: (index?.docs ?? []).map((doc) =>
      hitSet.has(doc.path) ? { ...doc, useCount: doc.useCount + 1 }
        : missSet.has(doc.path) ? { ...doc, missCount: doc.missCount + 1 }
          : doc)
  }));
}

// R7-E2: parse a file echo tolerantly — one id per line, whitespace trimmed, blanks dropped. Unknown ids
// survive here and fail the caller's intersection against injected evidence. Returns null when the file
// does not exist (vs [] for an empty file) so the caller can leave a resolved-but-unechoed nonce pending.
export async function readEchoFile(this: Context, nonce: string): Promise<string[] | null> {
  try {
    return parseEchoIds(await readFile(join(this.config.dataDir, "echo", nonce), "utf8"));
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

// T8/P9: build one durable classification record for a nonce about to be consumed. hits/misses mirror
// the exporter's manifest∩echo test (kn: paths normalized on both sides; personal ids have no miss
// channel, so an unserved personal echo lands in neither) — echoedIds keeps the raw lines so the
// exporter can reclassify against its own spine.
export function buildUsageLabel(this: Context, wn: InjectionWindow, echoed: string[], outcome: "success" | "error" | null): UsageLabelRecord {
  const recordedAt = new Date().toISOString();
  return makeUsageLabel(wn, echoed, outcome, {
    id: `ul-${recordedAt.slice(0, 10)}-${randomUUID().slice(0, 8)}`,
    recordedAt,
  }, process.platform === "win32");
}

// T8/P9: append-only usage-labels.jsonl. NOT best-effort on its own — the caller relies on a throw
// here reaching creditWindowEcho's outer catch BEFORE the echo files are deleted, so a failed append
// never silently consumes the only copy of the signal.
export async function appendUsageLabels(this: Context, records: UsageLabelRecord[]): Promise<void> {
  if (records.length === 0) return;
  const text = records.map((record) => JSON.stringify(record) + "\n").join("");
  await this.withLock(() => appendFile(this.usageLabelPath, text, "utf8"));
}

// R7-E2/E3: delete a window nonce's echo + context file after it is credited (or error-vetoed). rm
// force-ignores a missing file so the call is idempotent across the credit-then-delete crash window and
// the fail-open case where only one of the two files was written. A veto is logged; a normal credit is not.
export async function discardEchoFiles(this: Context, nonce: string, veto: boolean): Promise<void> {
  await rm(join(this.config.dataDir, "echo", nonce), { force: true });
  await rm(join(this.config.dataDir, "context", `${nonce}.md`), { force: true });
  if (veto) {
    // R20-T01: a veto is the driver-said-error audit trail (its echo/context files were discarded
    // uncredited), not a store failure — classify info so it never inflates the "err" health count.
    await this.logStoreError({ kind: "info", type: "echo-veto", nonce });
  }
}

// R7-E2: sweep context/ and echo/ so neither directory accumulates. A file older than the TTL was never
// credit-deleted — either an orphan (its MemoryInjection evidence never landed, e.g. E1 fail-open) or an
// abandoned session whose closing hook_stop never arrived. TTL-gating (not immediate orphan deletion)
// deliberately spares a context file in the race window between the hook's writeContext and its later
// evidence append. Best-effort: a file vanishing mid-sweep (a concurrent credit-delete) is not an error.
export async function sweepEchoFiles(this: Context): Promise<void> {
  const ttlMs = Number.isFinite(this.config.echoTtlMs) ? this.config.echoTtlMs : 7 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  for (const dir of ["context", "echo"]) {
    const dirPath = join(this.config.dataDir, dir);
    let entries: string[];
    try {
      entries = await readdir(dirPath);
    } catch {
      continue; // directory not created yet → nothing to sweep
    }
    // A7-T03: batch this dir pass's orphan log rows into ONE lock section instead of taking the write
    // lock once per orphan (a pileup of expired files would otherwise serialize dozens of lock cycles).
    const orphans: StoreErrorRow[] = [];
    for (const name of entries) {
      const filePath = join(dirPath, name);
      try {
        const info = await stat(filePath);
        if (!info.isFile() || now - info.mtimeMs <= ttlMs) continue;
        await rm(filePath, { force: true });
        orphans.push({ kind: "info", type: "echo-orphan", file: `${dir}/${name}`, ageMs: now - info.mtimeMs });
      } catch {
        // best-effort: skip a file that vanished or could not be stat'd.
      }
    }
    await this.logStoreError(orphans); // one lock section per dir; a no-op when nothing expired
  }
}
