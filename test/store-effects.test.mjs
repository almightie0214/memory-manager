import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { root } from "../scripts/verify-lib.mjs";

const attributionUrl = pathToFileURL(join(root, "dist", "store-attribution.js"));

test("store attribution planners are deterministic and side-effect free", async () => {
  const {
    buildUsageLabel,
    classifyKnowledgeEcho,
    planEchoCredit,
    planRecallRegistration,
    resolveInjectionSet,
  } = await import(attributionUrl);

  const checkpoints = [
    { id: "s0", reason: "hook_stop", receivedAt: "2026-07-01T00:00:00.000Z", harness: "codex", cwd: "C:/repo" },
    { id: "s1", reason: "hook_stop", receivedAt: "2026-07-01T00:00:10.000Z", harness: "codex", cwd: "C:/repo" },
  ];
  const selector = resolveInjectionSet({}, checkpoints[1], checkpoints, 1);
  assert.equal(selector.keyed, false);
  assert.equal(selector.matches({
    event: "MemoryInjection",
    receivedAt: "2026-07-01T00:00:05.000Z",
    harness: "codex",
    cwd: "C:/repo",
  }), true);
  assert.equal(selector.matches({
    event: "MemoryInjection",
    receivedAt: "2026-07-01T00:00:05.000Z",
    harness: "claude",
    cwd: "C:/repo",
  }), false);

  const credit = planEchoCredit(
    ["m-1", "m-2", "kn:docs/a.md"],
    ["m-1", "unknown"],
    [["m-2", "kn:docs/a.md", "kn:docs/missing.md"]],
  );
  assert.deepEqual(credit, {
    creditedMemoryIds: ["m-1", "m-2"],
    echoedKnowledgeIds: ["docs/a.md", "docs/missing.md"],
  });
  assert.deepEqual(
    classifyKnowledgeEcho(["docs/a.md"], credit.echoedKnowledgeIds),
    { hits: ["docs/a.md"], misses: ["docs/missing.md"] },
  );

  const labelInput = {
    nonce: "n-1",
    cwd: "C:/repo",
    sessionId: "session-1",
    served: ["m-1", "kn:docs\\a.md"],
  };
  const labelAudit = { id: "ul-fixed", recordedAt: "2026-07-01T00:00:20.000Z" };
  const first = buildUsageLabel(labelInput, ["m-1", "kn:docs/a.md", "kn:docs/missing.md"], "success", labelAudit);
  const second = buildUsageLabel(labelInput, ["m-1", "kn:docs/a.md", "kn:docs/missing.md"], "success", labelAudit);
  assert.deepEqual(first, second);
  assert.deepEqual(first.hits, ["m-1", "kn:docs/a.md"]);
  assert.deepEqual(first.misses, ["kn:docs/missing.md"]);

  const sessions = [{
    id: "session-1",
    task: "task",
    project: "project",
    harness: "codex",
    tags: [],
    startedAt: "2026-07-01T00:00:00.000Z",
    status: "active",
    recalledMemoryIds: ["m-1"],
    notes: [],
  }];
  const registration = planRecallRegistration(sessions, ["m-1", "m-2"], {
    task: "task",
    project: "project",
    harness: "codex",
  });
  assert.deepEqual(registration?.sessions[0].recalledMemoryIds, ["m-1", "m-2"]);
  assert.deepEqual(sessions[0].recalledMemoryIds, ["m-1"], "planner must not mutate caller state");

  const source = readFileSync(join(root, "src", "store-attribution.ts"), "utf8");
  assert.doesNotMatch(source, /node:fs|node:path|Date\.|randomUUID|withLock|appendFile|writeFile/);
});

test("store drain planners preserve monotonic offsets and conservative compaction", async () => {
  const {
    planCandidateCompaction,
    planCheckpointRun,
    planDrainProgress,
    planRotation,
    retainedRawLines,
  } = await import(pathToFileURL(join(root, "dist", "store-drain.js")));

  assert.deepEqual(
    planDrainProgress({ checkpointOffset: 3, eventOffset: 8 }, {
      checkpointOffset: 4,
      eventOffset: 10,
    }),
    { checkpointOffset: 4, eventOffset: 10 },
  );

  assert.deepEqual(
    planRotation({
      checkpointOffset: 100,
      eventOffset: 200,
      checkpoints: Array.from({ length: 120 }, (_, index) => ({
        receivedAt: `2026-07-01T00:${String(index).padStart(2, "0")}:00.000Z`,
      })),
      events: Array.from({ length: 220 }, (_, index) => ({
        receivedAt: `2026-07-01T00:${String(index).padStart(2, "0")}:30.000Z`,
      })),
      cap: 20,
    }),
    {
      checkpointCut: 0,
      eventCut: 99,
      nextState: { checkpointOffset: 100, eventOffset: 101 },
    },
  );

  const checkpoints = [
    { id: "a0", reason: "hook_stop", receivedAt: "01", harness: "codex", cwd: "C:/a" },
    { id: "b0", reason: "hook_stop", receivedAt: "02", harness: "codex", cwd: "C:/b" },
    { id: "a1", reason: "hook_stop", receivedAt: "03", harness: "codex", cwd: "C:/a" },
    { id: "a2", reason: "hook_precompact", receivedAt: "04", harness: "codex", cwd: "C:/a" },
  ];
  const run = planCheckpointRun(checkpoints, 2);
  assert.equal(run.runEnd, 3);
  assert.equal(run.previousBoundary.id, "a0", "interleaved stream must not become the window boundary");
  assert.equal(run.coalesced, 1);

  const claim = { id: "claimed", extractedAt: "01", memoryId: "accepting-10-token", state: "candidate" };
  const terminal = { id: "terminal", extractedAt: "00", memoryId: "memory-1", state: "validated" };
  const compacted = planCandidateCompaction([
    { id: "new", extractedAt: "02", state: "candidate" },
    claim,
    terminal,
  ], 1);
  assert.deepEqual(compacted.archived, [terminal]);
  assert.deepEqual(compacted.live, [{ id: "new", extractedAt: "02", state: "candidate" }, claim]);
  assert.equal(retainedRawLines("a\nb\nc\n", 2), "b\nc\n");

  const source = readFileSync(join(root, "src", "store-drain.ts"), "utf8");
  assert.doesNotMatch(source, /node:fs|node:path|Date\.|withLock|drainLock|appendFile|writeFile|generateJson/);
});
