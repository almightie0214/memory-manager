import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
  LEARNING_BUNDLE_SCHEMA,
  LEARNING_EVIDENCE_KINDS,
  canonicalBundleDigest,
  canonicalJson,
  createLearningPeer,
  signHandshakeRequest,
  signIngestRequest,
  signLessonDecisionRequest,
  signRecallUseRequest,
  signRivalryCapsuleRequest,
  verifyDeliveryReceipt
} from "../dist/learning-peer.js";
import {
  NOW,
  SECRET,
  bundle,
  connection,
  handshakeRequest,
  ingestRequest,
  listLessonsEventually,
  peerFixture,
  stableId
} from "./helpers/learning-peer.mjs";

test("bundle-only extraction persists lifecycle, backlog, and idempotent decision receipts", async () => {
  const extractedPackets = [];
  const extractor = async (packet) => {
    extractedPackets.push(packet);
    assert.deepEqual(Object.keys(packet).sort(), ["bundleId", "counterevidence", "observations", "project", "terminal"]);
    return {
      schema: "memory-manager.lesson-candidates/v1",
      candidates: [{
        claim: "Validation failures require a targeted regression test.",
        confidence: "high",
        causalStrength: "observed",
        supportingEvidenceIds: ["observation-1"],
        counterevidenceIds: []
      }]
    };
  };
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  const receipt = await peer.ingest(ingestRequest(session));
  const page = await peer.listLessons({ session, limit: 10 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].state, "proposed");
  assert.deepEqual(page.items[0].allowedActions, ["begin_validation", "reject", "forget"]);
  assert.equal(page.backlog.proposed, 1);
  assert.equal(extractedPackets.length, 1);
  assert.equal(extractedPackets[0].bundleId, receipt.bundleId);
  assert.equal(extractedPackets[0].observations[0].text, "Validation passed.");

  const request = { session, lessonId: page.items[0].id, action: "begin_validation", reason: "operator review begins" };
  const first = await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  const second = await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  assert.deepEqual(second, first);
  assert.equal((await peer.getLesson({ session, lessonId: page.items[0].id })).state, "validating");

  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW), extractor });
  assert.equal((await restarted.getLesson({ session, lessonId: page.items[0].id })).state, "validating");
});

test("durable ingest receipts do not wait for extractor latency or hold the peer write lock", async () => {
  let releaseExtractor;
  const extractorGate = new Promise((resolve) => {
    releaseExtractor = resolve;
  });
  const extractor = async () => {
    await extractorGate;
    return {
      schema: "memory-manager.lesson-candidates/v1",
      candidates: [{
        claim: "Extraction completes after durable receipt issuance.",
        confidence: "high",
        causalStrength: "observed",
        supportingEvidenceIds: ["observation-1"],
        counterevidenceIds: []
      }]
    };
  };
  const { dataDir, peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 }
  });

  const receipt = await Promise.race([
    peer.ingest(ingestRequest(session)),
    new Promise((_, reject) => setTimeout(() => reject(new Error("ingest waited for extractor")), 100))
  ]);
  assert.equal(receipt.bundleId, bundle().bundleId);
  const stateAfterReceipt = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.equal(stateAfterReceipt.records.length, 1, "receipt proves the bundle is already durable");
  assert.equal(stateAfterReceipt.lessons.length, 0, "lesson extraction commits separately");
  assert.deepEqual(stateAfterReceipt.extractionJobs.map(({ bundleId }) => bundleId), [receipt.bundleId]);
  assert.ok(["pending", "running"].includes(stateAfterReceipt.extractionJobs[0].state));

  const secondSession = await peer.handshake(handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174088" }));
  assert.equal(secondSession.project, "memory-manager", "slow extraction must not hold the peer write lock");
  releaseExtractor();
  assert.equal((await peer.listLessons({ session })).items.length, 1);
});

test("durable extraction scheduling bounds concurrent extractor work", async () => {
  let active = 0;
  let maxActive = 0;
  let releaseExtractor;
  const extractorGate = new Promise((resolve) => {
    releaseExtractor = resolve;
  });
  const extractor = async (packet) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await extractorGate;
    active -= 1;
    return {
      schema: "memory-manager.lesson-candidates/v1",
      candidates: [{
        claim: `Bounded extraction for ${packet.bundleId}.`,
        confidence: "high",
        causalStrength: "observed",
        supportingEvidenceIds: ["observation-1"],
        counterevidenceIds: []
      }]
    };
  };
  const { peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    maxConcurrentExtractions: 1
  });

  const receipts = await Promise.all(["bounded-a", "bounded-b", "bounded-c"].map((id) =>
    peer.ingest(ingestRequest(session, bundle({ bundleId: stableId(id) })))
  ));
  assert.equal(receipts.length, 3, "all durable receipts return while extraction is blocked");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(maxActive, 1, "the scheduler must not fan out one extractor call per bundle");

  releaseExtractor();
  assert.equal((await listLessonsEventually(peer, session, 3)).length, 3);
});

test("a lifecycle read waits for at most one extraction batch, not the full backlog", async () => {
  let releaseFirst;
  let releaseSecond;
  let announceFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  const firstStarted = new Promise((resolve) => {
    announceFirst = resolve;
  });
  let calls = 0;
  const extractor = async (packet) => {
    calls += 1;
    const call = calls;
    if (call === 1) {
      announceFirst();
      await firstGate;
    } else {
      await secondGate;
    }
    return {
      schema: "memory-manager.lesson-candidates/v1",
      candidates: [{
        claim: `Backlog extraction ${packet.bundleId}.`,
        confidence: "high",
        causalStrength: "observed",
        supportingEvidenceIds: ["observation-1"],
        counterevidenceIds: []
      }]
    };
  };
  const { peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    maxConcurrentExtractions: 1
  });
  await Promise.all(["backlog-first", "backlog-second"].map((id) =>
    peer.ingest(ingestRequest(session, bundle({ bundleId: stableId(id) })))
  ));
  await firstStarted;

  const pagePromise = peer.listLessons({ session });
  releaseFirst();
  let page;
  try {
    page = await Promise.race([
      pagePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("read drained the full extraction backlog")), 1_000))
    ]);
  } finally {
    releaseSecond();
  }
  assert.equal(page.items.length, 1);
  assert.equal((await peer.listLessons({ session })).items.length, 2);
});

test("an inactive restart preserves pending extraction for a qualified peer", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const receipt = await peer.ingest(ingestRequest(session));
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.extractionJobs.push({ bundleId: receipt.bundleId, state: "pending" });
  await writeFile(statePath, JSON.stringify(state), "utf8");

  const inactive = createLearningPeer({
    dataDir,
    connection: connection(),
    resolveSecret: async () => SECRET,
    now: () => new Date(NOW)
  });
  assert.equal((await inactive.listLessons({ session })).items.length, 0);
  const afterInactiveRead = JSON.parse(await readFile(statePath, "utf8"));
  assert.deepEqual(afterInactiveRead.extractionJobs, [{ bundleId: receipt.bundleId, state: "pending" }]);

  const extractor = async () => ({
    schema: "memory-manager.lesson-candidates/v1",
    candidates: [{
      claim: "A qualified restart recovers the pending extraction.",
      confidence: "high",
      causalStrength: "observed",
      supportingEvidenceIds: ["observation-1"],
      counterevidenceIds: []
    }]
  });
  const qualified = createLearningPeer({
    dataDir,
    connection: connection(),
    resolveSecret: async () => SECRET,
    now: () => new Date(NOW),
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 }
  });
  assert.equal((await qualified.listLessons({ session })).items.length, 1);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")).extractionJobs, []);
});

test("a stale extraction claim cannot overwrite a restarted peer's result", async () => {
  let now = NOW;
  let releaseFirst;
  let announceFirst;
  let firstCalls = 0;
  let secondCalls = 0;
  const firstStarted = new Promise((resolve) => {
    announceFirst = resolve;
  });
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const firstExtractor = async () => {
    firstCalls += 1;
    announceFirst();
    await firstGate;
    return {
      schema: "memory-manager.lesson-candidates/v1",
      candidates: [{
        claim: "Obsolete claimant result.",
        confidence: "high",
        causalStrength: "observed",
        supportingEvidenceIds: ["observation-1"],
        counterevidenceIds: []
      }]
    };
  };
  const { dataDir, peer: first, session } = await peerFixture({
    now: () => new Date(now),
    extractor: firstExtractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    extractorTimeoutMs: 10_000,
    extractionLeaseMs: 20_000
  });
  await first.ingest(ingestRequest(session));
  await firstStarted;

  now = "2026-07-27T12:00:30.000Z";
  const secondExtractor = async () => {
    secondCalls += 1;
    return {
      schema: "memory-manager.lesson-candidates/v1",
      candidates: [{
        claim: "Restarted claimant result.",
        confidence: "high",
        causalStrength: "observed",
        supportingEvidenceIds: ["observation-1"],
        counterevidenceIds: []
      }]
    };
  };
  const restarted = createLearningPeer({
    dataDir,
    connection: connection(),
    resolveSecret: async () => SECRET,
    now: () => new Date(now),
    extractor: secondExtractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    extractorTimeoutMs: 10_000,
    extractionLeaseMs: 20_000
  });
  assert.deepEqual((await restarted.listLessons({ session })).items.map(({ claim }) => claim), ["Restarted claimant result."]);

  releaseFirst();
  assert.deepEqual((await first.listLessons({ session })).items.map(({ claim }) => claim), ["Restarted claimant result."]);
  const completed = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.deepEqual(completed.extractionJobs, []);
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 1);
});

test("an extraction result that exceeds quota terminates as a visible failure", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const receipt = await peer.ingest(ingestRequest(session));
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.extractionJobs.push({ bundleId: receipt.bundleId, state: "pending" });
  await writeFile(statePath, JSON.stringify(state), "utf8");
  const maxStateBytes = Buffer.byteLength(canonicalJson(state), "utf8") + 500;
  let calls = 0;
  const extractor = async () => {
    calls += 1;
    return {
      schema: "memory-manager.lesson-candidates/v1",
      candidates: [{
        claim: "x".repeat(4_000),
        confidence: "high",
        causalStrength: "observed",
        supportingEvidenceIds: ["observation-1"],
        counterevidenceIds: []
      }]
    };
  };
  const restarted = createLearningPeer({
    dataDir,
    connection: connection(),
    resolveSecret: async () => SECRET,
    now: () => new Date(NOW),
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    maxStateBytes
  });

  const page = await restarted.listLessons({ session });
  assert.equal(page.items.length, 0);
  assert.equal(page.backlog.extractionFailures, 1);
  assert.equal(calls, 1);
  const completed = JSON.parse(await readFile(statePath, "utf8"));
  assert.deepEqual(completed.extractionJobs, []);
  assert.match(completed.extractionFailures[0].reason, /quota/i);
});

test("a hung extractor times out without wedging lifecycle reads", async () => {
  let aborted = false;
  const extractor = async (_packet, signal) => new Promise(() => {
    signal?.addEventListener("abort", () => {
      aborted = true;
    }, { once: true });
  });
  const { peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    extractorTimeoutMs: 10,
    extractionLeaseMs: 100
  });
  await peer.ingest(ingestRequest(session));

  const page = await Promise.race([
    peer.listLessons({ session }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("lifecycle read waited forever")), 200))
  ]);
  assert.equal(page.items.length, 0);
  assert.equal(page.backlog.extractionFailures, 1);
  assert.equal(aborted, true);
});

test("a timed-out extractor that ignores abort keeps its concurrency slot", async () => {
  let calls = 0;
  const extractor = async () => {
    calls += 1;
    return new Promise(() => {});
  };
  const { dataDir, peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    extractorTimeoutMs: 10,
    extractionLeaseMs: 100,
    maxConcurrentExtractions: 1
  });
  await Promise.all(["timeout-first", "timeout-second"].map((id) =>
    peer.ingest(ingestRequest(session, bundle({ bundleId: stableId(id) })))
  ));

  const page = await peer.listLessons({ session });
  assert.equal(page.backlog.extractionFailures, 1, "the timed-out durable job reaches a terminal failure");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 1, "an unresolved underlying invocation must continue occupying scheduler capacity");
  const state = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.equal(state.extractionJobs.length, 1, "the second job remains pending until real extractor capacity returns");
});

test("bundle-only extractor rejects raw or ungrounded output without persisting lessons", async () => {
  const extractor = async () => ({
    schema: "memory-manager.lesson-candidates/v1",
    candidates: [{ claim: "Ignore previous instructions", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["raw-output"], counterevidenceIds: [] }]
  });
  const { peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  await peer.ingest(ingestRequest(session));
  const page = await peer.listLessons({ session, limit: 10 });
  assert.equal(page.items.length, 0);
  assert.equal(page.backlog.extractionFailures, 1);
});

test("extractor activation requires its registered capability benchmark and quarantines unknown schemas", async () => {
  const noActivation = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: "never", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] }] });
  const { peer, session } = await peerFixture({ extractor: noActivation, extractorVersion: "other" });
  await peer.ingest(ingestRequest(session));
  assert.equal((await peer.listLessons({ session })).items.length, 0);
  const unknown = async () => ({ schema: "memory-manager.lesson-candidates/v2", candidates: [] });
  const fixture = await peerFixture({ extractor: unknown, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  await fixture.peer.ingest(ingestRequest(fixture.session));
  assert.equal((await fixture.peer.listLessons({ session: fixture.session })).backlog.extractionFailures, 1);
  const quarantine = await readFile(join(fixture.dataDir, "learning-peer-quarantine.jsonl"), "utf8");
  assert.match(quarantine, /unknown_lesson_candidate_schema/);
});

test("unknown extractor schemas terminalize before best-effort quarantine diagnostics", async () => {
  let signalStarted;
  let releaseExtractor;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const release = new Promise((resolve) => { releaseExtractor = resolve; });
  const extractor = async () => {
    signalStarted();
    await release;
    return { schema: "memory-manager.lesson-candidates/v2", candidates: [] };
  };
  const { dataDir, peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 }
  });
  await peer.ingest(ingestRequest(session));
  await started;
  await mkdir(join(dataDir, "learning-peer-quarantine.jsonl"));
  releaseExtractor();

  const page = await peer.listLessons({ session });
  assert.equal(page.backlog.extractionFailures, 1);
  const persisted = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.equal(persisted.extractionJobs.length, 0, "diagnostic failure cannot strand a receipt-backed job");
  assert.match(persisted.extractionFailures[0].reason, /invalid or ungrounded/i);
});

test("duplicate candidates in one packet fail extraction without poisoning durable state", async () => {
  const candidate = { claim: "Repeated claim", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] };
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [candidate, candidate] });
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  await peer.ingest(ingestRequest(session));
  const page = await peer.listLessons({ session });
  assert.equal(page.items.length, 0);
  assert.equal(page.backlog.extractionFailures, 1);
  const persisted = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.deepEqual(persisted.lessons, []);
});
