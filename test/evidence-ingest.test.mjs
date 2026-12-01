import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  LEARNING_EVIDENCE_SCHEMA,
  ingestLearningEvidenceFile,
  learningEvidenceEvent,
  parseLearningEvidenceJsonl
} from "../dist/evidence.js";
import {
  candidatePrompt,
  trimEventWindow
} from "../dist/extraction.js";
import {
  detectCheckpoint,
  isRelayBookkeepingPayload
} from "../dist/checkpoints.js";
import { MemoryStore } from "../dist/store.js";

function packet(overrides = {}) {
  return {
    schema: LEARNING_EVIDENCE_SCHEMA,
    id: "run-42/task-8",
    producer: "test-runner",
    occurredAt: "2026-07-27T00:00:00.000Z",
    project: "memory-manager",
    task: "Improve standalone evidence ingestion",
    summary: "The retry eventually passed.",
    evidence: {
      observations: [
        { kind: "failure", text: "tool failed with exit 1" },
        { kind: "verification", text: "fixed quoting and verification passed" }
      ]
    },
    ...overrides
  };
}

function config(dataDir) {
  return {
    dataDir,
    ollamaHost: "http://127.0.0.1:1",
    embedModel: "nomic-embed-text",
    obsidianFolder: "x",
    repoMemoryFolder: ".memory/agent",
    graphifyDir: join(dataDir, "graphify"),
    hookMode: "smart",
    minScore: 0
  };
}

test("standalone JSONL ingestion is strict, sanitized, checkpointed, and idempotent", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mm-evidence-ingest-"));
  const sourcePath = join(dataDir, "producer.jsonl");
  await writeFile(
    sourcePath,
    JSON.stringify(packet({
      evidence: {
        observations: [{ kind: "failure", text: "token=abcdefghijklmnop" }]
      }
    })) + "\n",
    "utf8"
  );
  const store = new MemoryStore(config(dataDir));

  assert.deepEqual(
    await ingestLearningEvidenceFile(sourcePath, store),
    { packets: 1, stored: 1, duplicates: 0 }
  );
  assert.deepEqual(
    await ingestLearningEvidenceFile(sourcePath, store),
    { packets: 1, stored: 0, duplicates: 1 }
  );

  const events = (await readFile(join(dataDir, "hook-events.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/)
    .map(JSON.parse);
  const checkpoints = (await readFile(join(dataDir, "checkpoints.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/)
    .map(JSON.parse);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "LearningEvidence");
  assert.equal(events[0].id, "evidence:test-runner:run-42/task-8");
  assert.equal(events[0].payload.evidence.observations[0].text, "token=***");
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].reason, "learning_evidence_import");
  assert.equal(checkpoints[0].sourceEventId, "evidence:test-runner:run-42/task-8");
});

test("re-import repairs an event persisted before its checkpoint", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mm-evidence-repair-"));
  const sourcePath = join(dataDir, "producer.jsonl");
  const value = packet();
  await writeFile(sourcePath, JSON.stringify(value) + "\n", "utf8");
  await writeFile(
    join(dataDir, "hook-events.jsonl"),
    JSON.stringify(learningEvidenceEvent(value)) + "\n",
    "utf8"
  );
  const store = new MemoryStore(config(dataDir));

  assert.deepEqual(
    await ingestLearningEvidenceFile(sourcePath, store),
    { packets: 1, stored: 1, duplicates: 0 }
  );
  const events = (await readFile(join(dataDir, "hook-events.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/);
  const checkpoints = (await readFile(join(dataDir, "checkpoints.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/)
    .map(JSON.parse);
  assert.equal(events.length, 1);
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].sourceEventId, "evidence:test-runner:run-42/task-8");
});

test("unknown schemas and malformed packets fail before store mutation", () => {
  assert.throws(
    () => parseLearningEvidenceJsonl(JSON.stringify(packet({ schema: "unknown/v9" }))),
    /line 1.*unsupported schema/i
  );
  assert.throws(
    () => parseLearningEvidenceJsonl(JSON.stringify(packet({ id: "" }))),
    /line 1.*id/i
  );
  assert.throws(
    () => parseLearningEvidenceJsonl("{not-json}"),
    /line 1.*invalid JSON/i
  );
});

test("producer scopes packet identity and project scopes extraction streams", () => {
  const runnerA = learningEvidenceEvent(packet({
    id: "shared-id",
    producer: "runner-a",
    project: "project-a"
  }));
  const runnerB = learningEvidenceEvent(packet({
    id: "shared-id",
    producer: "runner-b",
    project: "project-a"
  }));
  const otherProject = learningEvidenceEvent(packet({
    id: "other-id",
    producer: "runner-a",
    project: "project-b"
  }));

  assert.notEqual(runnerA.id, runnerB.id);
  assert.notEqual(runnerA.harness, otherProject.harness);
  assert.equal(
    parseLearningEvidenceJsonl([
      JSON.stringify(packet({ id: "shared-id", producer: "runner-a" })),
      JSON.stringify(packet({ id: "shared-id", producer: "runner-b" }))
    ].join("\n")).length,
    2
  );
});

test("plain relay Stops stay suppressed while explicit credit keys survive", () => {
  const plain = {
    task: "M1-T08 — improve extraction",
    result: "success: done",
    sessionOutcome: "success"
  };
  assert.equal(isRelayBookkeepingPayload(plain), true);
  assert.equal(detectCheckpoint("Stop", plain), undefined);

  for (const credit of [
    { recallPointer: "Memory context: C:/data/context/abcdef12.md" },
    { usedMemoryIds: ["memory-1"] },
    { sessionId: "camel-session" },
    { session_id: "snake-session" }
  ]) {
    const payload = { ...plain, ...credit };
    assert.equal(isRelayBookkeepingPayload(payload), false);
    assert.equal(detectCheckpoint("Stop", payload), "hook_stop");
  }
});

test("structured evidence is primary in extraction and survives context trimming", () => {
  const evidenceEvent = {
    id: "evidence:test-runner:run-42/task-8",
    event: "LearningEvidence",
    receivedAt: "2026-07-27T00:00:00.000Z",
    harness: "evidence:test-runner:memory-manager",
    payload: packet()
  };
  const promptEvent = {
    event: "UserPromptSubmit",
    payload: { prompt: "P".repeat(2_000) }
  };
  const noiseEvent = {
    event: "PostToolUse",
    payload: { toolResponse: "N".repeat(2_000) }
  };

  const prompt = candidatePrompt([evidenceEvent]);
  assert.match(prompt, /LearningEvidence.*primary execution evidence/i);
  assert.match(prompt, /summary.*supplemental claim/i);

  const trimmed = trimEventWindow(
    [promptEvent, evidenceEvent, noiseEvent],
    1,
    candidatePrompt
  );
  assert.equal(trimmed.window.length, 1);
  assert.deepEqual(trimmed.window[0], evidenceEvent);
});
