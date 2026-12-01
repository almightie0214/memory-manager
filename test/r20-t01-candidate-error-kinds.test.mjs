// R20-T01 regression: candidate-errors 성분 분리. logStoreError records carry an additive
// `kind` (skip|info|failure) assigned at write time, and deriveBacklog's errorCounts must count
// FAILURES ONLY while skip/info (and kind-less legacy lines) are tallied in separate buckets — so
// the status/memory_stats "err" line reflects real failures instead of a bookkeeping-inflated total.
// Imports dist/ — build first. Run: node --test test/r20-t01-candidate-error-kinds.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeStore, root } from "../scripts/verify-lib.mjs";

const tmpDirs = [];
after(() => { for (const dir of tmpDirs.reverse()) rmSync(dir, { recursive: true, force: true }); });

async function loadPipeline() {
  return import(pathToFileURL(join(root, "dist", "pipeline.js")));
}

function line(obj) { return JSON.stringify(obj); }

test("R20-T01 deriveBacklog counts failures only; skip/info/legacy are separate buckets", async () => {
  const { deriveBacklog } = await loadPipeline();
  // A realistic candidate-errors mix: 2 failures, 1 skip, 2 info, 1 kind-less legacy line.
  const candidateErrors = [
    line({ kind: "failure", message: "invalid JSON", occurredAt: "2026-07-16T01:00:00.000Z" }),
    line({ kind: "failure", type: "mirror", message: "boom", occurredAt: "2026-07-16T02:00:00.000Z" }),
    line({ kind: "skip", message: "bookkeeping-only: Stop-only window skipped extraction", occurredAt: "2026-07-16T03:00:00.000Z" }),
    line({ kind: "info", type: "echo-orphan", occurredAt: "2026-07-16T04:00:00.000Z" }),
    line({ kind: "info", type: "candidate-cap", occurredAt: "2026-07-16T05:00:00.000Z" }),
    line({ message: "legacy line, no kind", occurredAt: "2026-07-16T06:00:00.000Z" }),
  ].join("\n") + "\n";

  const snapshot = deriveBacklog({
    checkpointsText: "",
    eventsText: "",
    memoriesText: "",
    errors: [{ file: "candidate-errors.jsonl", text: candidateErrors }],
    state: { checkpointOffset: 0, eventOffset: 0 },
  });

  // errorCounts is FAILURES ONLY — not the raw 6-line total.
  assert.deepEqual(snapshot.errorCounts, [{ tag: "candidate", count: 2 }], "errorCounts must count failures only.");
  assert.deepEqual(snapshot.skippedCounts, [{ tag: "candidate", count: 1 }], "skip lines tallied separately.");
  assert.deepEqual(snapshot.infoCounts, [{ tag: "candidate", count: 2 }], "info lines tallied separately.");
  assert.deepEqual(snapshot.legacyCounts, [{ tag: "candidate", count: 1 }], "kind-less legacy lines tallied separately.");
  // newestError still tracks the newest of ALL rows (the audit trail is not lost).
  assert.equal(snapshot.newestError, "2026-07-16T06:00:00.000Z");
});

test("R20-T01 hook-errors.jsonl is all-failure: every line counts as failure", async () => {
  const { deriveBacklog } = await loadPipeline();
  // hook-errors.jsonl carries no `kind` and stays all-failure by contract — its kind-less lines must
  // NOT drain into the legacy bucket, they count as failures.
  const hookErrors = [
    line({ message: "hook append failed", occurredAt: "2026-07-16T01:00:00.000Z" }),
    line({ message: "hook append failed 2", occurredAt: "2026-07-16T02:00:00.000Z" }),
  ].join("\n") + "\n";

  const snapshot = deriveBacklog({
    checkpointsText: "",
    eventsText: "",
    memoriesText: "",
    errors: [{ file: "hook-errors.jsonl", text: hookErrors }],
    state: { checkpointOffset: 0, eventOffset: 0 },
  });

  assert.deepEqual(snapshot.errorCounts, [{ tag: "hook", count: 2 }], "hook lines count as failures.");
  assert.deepEqual(snapshot.skippedCounts, [], "no skip bucket for hook.");
  assert.deepEqual(snapshot.infoCounts, [], "no info bucket for hook.");
  assert.deepEqual(snapshot.legacyCounts, [], "hook kind-less lines are failures, not legacy.");
});

test("R20-T01 logStoreError stamps kind at write time (skip/info/failure classified on write)", async () => {
  const { readFile } = await import("node:fs/promises");
  const dataDir = mkdtempSync(join(tmpdir(), "test-r20t01-"));
  tmpDirs.push(dataDir);
  const store = await makeStore(dataDir);

  // A bookkeeping-only Stop window and an all-Stop-only checkpoint route to logStoreError with
  // kind "skip"; drive that path through the public sweep of echo orphans which stamps "info".
  // Rather than reconstruct the whole drain, exercise the writer directly via a small reflection:
  // the private logStoreError is not public, so assert through a real skip/info-producing path.
  // sweepEchoFiles logs echo-orphan (info) — trigger it by making a stale echo file.
  const { mkdirSync, writeFileSync: wf, utimesSync } = await import("node:fs");
  mkdirSync(join(dataDir, "echo"), { recursive: true });
  const orphan = join(dataDir, "echo", "stale-nonce");
  wf(orphan, "[]", "utf8");
  const old = new Date(Date.now() - 999 * 24 * 60 * 60 * 1000);
  utimesSync(orphan, old, old);

  // maintainLogs / drain runs the sweep; call the public drain which sweeps as part of its cycle.
  await store.drainPending({});

  const errText = await readFile(join(dataDir, "candidate-errors.jsonl"), "utf8").catch(() => "");
  const rows = errText.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  const orphanRow = rows.find((r) => r.type === "echo-orphan");
  assert.ok(orphanRow, "echo-orphan row must be logged by the sweep.");
  assert.equal(orphanRow.kind, "info", "echo-orphan is classified info at write time.");
});
