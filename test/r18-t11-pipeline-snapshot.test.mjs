// R18-T11 regressions (design plan §T11): status and memory_stats must share ONE PipelineSnapshot
// derivation so their backlog/error counts cannot drift. Imports dist/ — build first.
// Run: node --test test/r18-t11-pipeline-snapshot.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeStore, root } from "../scripts/verify-lib.mjs";

const tmpDirs = [];
after(() => { for (const dir of tmpDirs.reverse()) rmSync(dir, { recursive: true, force: true }); });

function writeFixture(dataDir) {
  const ckpt = [JSON.stringify({ id: "c1" }), JSON.stringify({ id: "c2" }), JSON.stringify({ id: "c3" }), "{ corrupt ckpt"].join("\n") + "\n";
  const events = Array.from({ length: 5 }, (_, i) => JSON.stringify({ id: `e${i}` })).join("\n") + "\n{ corrupt ev\n";
  const memories = [JSON.stringify({ state: "promoted" }), JSON.stringify({ state: "candidate" }), JSON.stringify({ state: "promoted" })].join("\n") + "\n";
  writeFileSync(join(dataDir, "checkpoints.jsonl"), ckpt, "utf8");
  writeFileSync(join(dataDir, "hook-events.jsonl"), events, "utf8");
  writeFileSync(join(dataDir, "memories.jsonl"), memories, "utf8");
  writeFileSync(join(dataDir, "pipeline-state.json"), JSON.stringify({ checkpointOffset: 1, eventOffset: 2 }), "utf8");
  // R20-T01: candidate-errors rows now carry a severity `kind` stamped at write time. One failure, one
  // skip (bookkeeping), one info (echo-orphan), one kind-less legacy row (cap-rotated away over time).
  writeFileSync(join(dataDir, "candidate-errors.jsonl"), [
    JSON.stringify({ kind: "failure", message: "x", occurredAt: "2026-07-04T01:00:00.000Z" }),
    JSON.stringify({ kind: "skip", message: "bookkeeping-only", occurredAt: "2026-07-04T02:00:00.000Z" }),
    JSON.stringify({ kind: "info", type: "echo-orphan", occurredAt: "2026-07-04T03:00:00.000Z" }),
    JSON.stringify({ message: "z legacy", occurredAt: "2026-07-04T04:00:00.000Z" }),
  ].join("\n") + "\n", "utf8");
  writeFileSync(join(dataDir, "hook-errors.jsonl"), JSON.stringify({ message: "y", occurredAt: "2026-07-04T05:00:00.000Z" }) + "\n", "utf8");
}

test("R18-T11 memory_stats exposes the SAME PipelineSnapshot status derives (backlog/error parity)", async () => {
  const { collectPipelineSnapshot } = await import(pathToFileURL(join(root, "dist", "pipeline.js")));
  const dataDir = mkdtempSync(join(tmpdir(), "test-r18t11-snap-"));
  tmpDirs.push(dataDir);
  writeFixture(dataDir);

  const store = await makeStore(dataDir);
  const stats = await store.stats();
  const snapshot = await collectPipelineSnapshot(dataDir);

  // Parity: stats' pipeline field IS the shared snapshot (same fields, same values, same source files).
  assert.deepEqual(stats.pipeline, snapshot, "memory_stats and the status collector must agree exactly.");
  assert.equal(snapshot.pendingCheckpoints, 2, "3 parsed checkpoints − offset 1 (corrupt line not counted).");
  assert.equal(snapshot.unconsumedEvents, 3, "5 parsed events − offset 2 (corrupt line not counted).");
  assert.equal(snapshot.promoted, 2);
  assert.equal(snapshot.candidate, 1);
  assert.equal(snapshot.newestError, "2026-07-04T05:00:00.000Z");
  // R20-T01: errorCounts = FAILURES ONLY. The candidate skip/info/legacy rows go to their own buckets;
  // hook-errors.jsonl is all-failure (kind-less rows there count as failures, not legacy).
  assert.deepEqual(
    [...snapshot.errorCounts].sort((a, b) => a.tag.localeCompare(b.tag)),
    [{ tag: "candidate", count: 1 }, { tag: "hook", count: 1 }],
  );
  assert.deepEqual(snapshot.skippedCounts, [{ tag: "candidate", count: 1 }]);
  assert.deepEqual(snapshot.infoCounts, [{ tag: "candidate", count: 1 }]);
  assert.deepEqual(snapshot.legacyCounts, [{ tag: "candidate", count: 1 }]);
});

test("R18-T11 moved pure seams stay importable from their stable public paths (store.js / status.js)", async () => {
  // drain.ts and index.ts import formatDrainAllReport from store.js; verify-offline imports
  // deriveBacklog from status.js — the seam move must not break either path, and status must
  // serve the SAME function pipeline.js exports (shared derivation, not a copy).
  const storeMod = await import(pathToFileURL(join(root, "dist", "store.js")));
  const statusMod = await import(pathToFileURL(join(root, "dist", "status.js")));
  const pipelineMod = await import(pathToFileURL(join(root, "dist", "pipeline.js")));
  const persistenceMod = await import(pathToFileURL(join(root, "dist", "persistence.js")));
  assert.equal(typeof storeMod.formatDrainAllReport, "function");
  assert.equal(storeMod.formatDrainAllReport, pipelineMod.formatDrainAllReport, "store.js must re-export pipeline.js's formatDrainAllReport.");
  assert.equal(statusMod.deriveBacklog, pipelineMod.deriveBacklog, "status.js must re-export pipeline.js's deriveBacklog.");
  assert.equal(storeMod.STORE_LOCK_TIMEOUT, persistenceMod.STORE_LOCK_TIMEOUT, "store.js must re-export persistence.js's lock-timeout code.");
});
