// reject_candidate regression. Imports dist/ — build first (npm test does via pretest).
// Run: node --test test/reject-candidate.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeStore } from "../scripts/verify-lib.mjs";

const tmpDirs = [];
after(() => { for (const dir of tmpDirs.reverse()) rmSync(dir, { recursive: true, force: true }); });

const candidateRow = (overrides) => ({
  id: "cand-1", state: "candidate", title: "noise", summary: "noise summary", kind: "insight",
  project: "p", harness: "h", futureUse: "", stability: "low", confidence: "low", specificity: "low",
  ephemeral: false,
  evidence: { text: "e", checkpointId: "cp-1", eventIds: [], windowStart: "", windowEnd: "" },
  extractedAt: "2026-07-01T00:00:00.000Z", extractorModel: "m",
  ...overrides
});

test("rejectCandidate retires a gate-failed candidate, refuses memory-backed ones", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "test-reject-candidate-"));
  tmpDirs.push(dataDir);
  const rows = [
    candidateRow(),
    candidateRow({ id: "cand-2", memoryId: "mem-9", state: "validated" })
  ];
  writeFileSync(join(dataDir, "candidates.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
  const store = await makeStore(dataDir);

  // Gate-failed (no memoryId) → stamped deprecated with the reason as audit trail.
  const { candidate } = await store.rejectCandidate("cand-1", "noise from promotion review");
  assert.equal(candidate?.state, "deprecated", "Rejected candidate must be deprecated.");
  assert.equal(candidate?.rejectedReason, "noise from promotion review");
  const stored = readFileSync(join(dataDir, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const storedRejected = stored.find((row) => row.id === "cand-1");
  assert.equal(storedRejected?.state, "deprecated", "Deprecated state must persist so compactStore rotates it to the archive.");
  assert.equal(storedRejected?.rejectedReason, "noise from promotion review", "Reason must persist on the candidate record.");
  assert.equal(storedRejected?.memoryId, undefined, "Rejecting must not create or link a memory.");

  // Memory-backed → refuse (deprecate_memory on the memory is the right path); row untouched.
  const backed = await store.rejectCandidate("cand-2", "nope");
  assert.equal(backed.candidate?.memoryId, "mem-9");
  assert.equal(stored.find((row) => row.id === "cand-2").state, "validated");
  const after2 = readFileSync(join(dataDir, "candidates.jsonl"), "utf8");
  assert.ok(!after2.includes('"cand-2","state":"deprecated"'), "Memory-backed candidate must stay untouched.");

  // Unknown id → no candidate, store unchanged.
  const missing = await store.rejectCandidate("cand-404", "x");
  assert.equal(missing.candidate, undefined);
});
