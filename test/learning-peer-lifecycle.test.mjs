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

test("version 2 durable ingest state upgrades without losing receipt replay", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const request = ingestRequest(session);
  const receipt = await peer.ingest(request);
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  await writeFile(statePath, JSON.stringify({ version: 2, records: state.records, usedHandshakeNonces: state.usedHandshakeNonces }), "utf8");
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  assert.deepEqual(await restarted.ingest(request), receipt);
});

test("version 5 state upgrades with completed records and no fabricated extraction jobs", async () => {
  const { dataDir, peer, session } = await peerFixture();
  await peer.ingest(ingestRequest(session));
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.version = 5;
  delete state.extractionJobs;
  await writeFile(statePath, JSON.stringify(state), "utf8");

  const restarted = createLearningPeer({
    dataDir,
    connection: connection(),
    resolveSecret: async () => SECRET,
    now: () => new Date(NOW)
  });
  assert.equal((await restarted.listLessons({ session })).backlog.extractionFailures, 0);
  assert.deepEqual(await restarted.ingest(ingestRequest(session)), state.records[0].receipt);
  await restarted.handshake(handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174089" }));
  const upgraded = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(upgraded.version, 6);
  assert.deepEqual(upgraded.extractionJobs, []);
});

test("legacy signed records with terminal events outside event lineage retain receipt replay", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const legacyBundle = bundle({ terminal: { disposition: "success", occurredAt: NOW, eventId: "terminal-1" }, eventLineage: [{ id: "event-1", digest: stableId("event-1") }] });
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const payloadDigest = canonicalBundleDigest(legacyBundle);
  const receiptBody = { schema: "memory-manager.delivery-receipt/v1", bundleId: legacyBundle.bundleId, payloadDigest, bundleSchema: LEARNING_BUNDLE_SCHEMA,
    consumer: "memory-manager", consumerVersion: "0.1.0", capabilityRevision: "extractor-1", connectionRevision: "connection-7", trustAnchorId: "operator-anchor-1", channel: "local://memory-manager", receiptGeneration: 1, ingestedAt: NOW, storageRecordId: `record-${legacyBundle.bundleId.slice(0, 24)}` };
  const receipt = { ...receiptBody, receiptMac: createHmac("sha256", SECRET).update(canonicalJson(receiptBody), "utf8").digest("hex") };
  state.records = [{ bundleId: legacyBundle.bundleId, payloadDigest, bundle: legacyBundle, receipt }];
  state.version = 2;
  delete state.lessons; delete state.decisionReceipts; delete state.extractionFailures; delete state.extractionJobs;
  delete state.recallSnapshots; delete state.recallUseEchoes; delete state.rivalryCapsules;
  await writeFile(statePath, JSON.stringify(state), "utf8");
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  const legacyRequest = ingestRequest(session, legacyBundle);
  assert.deepEqual(await restarted.ingest(legacyRequest), receipt);
});

test("new bundles missing terminal lineage quarantine without creating durable state", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const invalid = bundle({
    bundleId: stableId("MMACP1-T03/missing-terminal-lineage"),
    terminal: { disposition: "success", occurredAt: NOW, eventId: "terminal-2" },
    eventLineage: [{ id: "event-1", digest: stableId("event-1") }]
  });
  await assert.rejects(peer.ingest(ingestRequest(session, invalid)), /invalid learning evidence bundle/i);
  const state = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  const quarantine = JSON.parse(await readFile(join(dataDir, "learning-peer-quarantine.jsonl"), "utf8"));
  assert.equal(state.records.length, 0);
  assert.deepEqual(quarantine.records.map(({ reason, bundleId }) => ({ reason, bundleId })), [
    { reason: "invalid_bundle", bundleId: invalid.bundleId }
  ]);
});

test("version 3 state with unverifiable session-bound decision receipts fails closed", async () => {
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: "Legacy claim", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] }] });
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  await peer.ingest(ingestRequest(session));
  const lessonId = (await peer.listLessons({ session })).items[0].id;
  const request = { session, lessonId, action: "begin_validation", reason: "legacy review" };
  const receipt = await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.version = 3;
  for (const lesson of state.lessons) delete lesson.lineageMac;
  // A v3 receipt lacked a canonical receipt-body MAC; it must not be silently discarded.
  state.decisionReceipts = [{ ...receipt, receiptMac: "a".repeat(64) }];
  delete state.extractionJobs; delete state.recallSnapshots; delete state.recallUseEchoes; delete state.rivalryCapsules;
  await writeFile(statePath, JSON.stringify(state), "utf8");
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  await assert.rejects(restarted.listLessons({ session }), /invalid or tampered/i);
});

test("version 3 migration rejects injected recall scopes", async () => {
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: "Legacy scope claim", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] }] });
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  await peer.ingest(ingestRequest(session));
  await peer.listLessons({ session });
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.version = 3;
  for (const lesson of state.lessons) { delete lesson.lineageMac; lesson.allowedRecallScopes = [{ role: "implement", profile: "full", taskClass: "build" }]; }
  state.decisionReceipts = [];
  delete state.extractionJobs; delete state.recallSnapshots; delete state.recallUseEchoes; delete state.rivalryCapsules;
  await writeFile(statePath, JSON.stringify(state), "utf8");
  await assert.rejects(createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) }).listLessons({ session }), /invalid or tampered/i);
});

test("version 3 migration rejects malformed collection invariants before durable rewrite", async () => {
  const { dataDir, peer, session } = await peerFixture();
  await peer.ingest(ingestRequest(session));
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.version = 3;
  state.records.push(structuredClone(state.records[0]));
  state.extractionFailures = [{ bundleId: "wrong", reason: 7, at: "not-a-date" }];
  delete state.extractionJobs; delete state.recallSnapshots; delete state.recallUseEchoes; delete state.rivalryCapsules;
  await writeFile(statePath, JSON.stringify(state), "utf8");
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  await assert.rejects(restarted.listLessons({ session }), /invalid or tampered/i);
});

test("decision receipts are durable across fresh sessions and reject receipt tampering", async () => {
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: "Exact claim", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] }] });
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  await peer.ingest(ingestRequest(session));
  const lessonId = (await peer.listLessons({ session })).items[0].id;
  const request = { session, lessonId, action: "begin_validation", reason: "review" };
  const receipt = await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  const fresh = await peer.handshake(handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174099" }));
  const replay = { ...request, session: fresh };
  assert.deepEqual(await peer.decideLesson({ ...replay, mac: signLessonDecisionRequest(replay, SECRET) }), receipt);
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const tampered = JSON.parse(await readFile(statePath, "utf8"));
  tampered.decisionReceipts[0].state = "promoted";
  await writeFile(statePath, JSON.stringify(tampered), "utf8");
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  await assert.rejects(restarted.listLessons({ session: fresh }), /invalid or tampered/i);
});

test("lessons reject ungrounded or cross-project durable lineage", async () => {
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: "Exact claim", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] }] });
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  await peer.ingest(ingestRequest(session));
  await peer.listLessons({ session });
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.lessons[0].supportingEvidenceIds = ["invented-evidence"];
  await writeFile(statePath, JSON.stringify(state), "utf8");
  await assert.rejects(peer.listLessons({ session }), /invalid or tampered/i);
});

test("supersession, exact dedup, durable expiry, and cursor validation preserve lifecycle", async () => {
  const claims = ["Exact claim", "Exact claim", "Reworded exact claim"];
  let run = 0;
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: claims[run++], confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] }] });
  let now = NOW;
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 }, validationDeadlineMs: 1, now: () => new Date(now) });
  await peer.ingest(ingestRequest(session, bundle({ bundleId: stableId("one") })));
  let first = (await peer.listLessons({ session })).items[0];
  const validating = { session, lessonId: first.id, action: "begin_validation", reason: "review" };
  await peer.decideLesson({ ...validating, mac: signLessonDecisionRequest(validating, SECRET) });
  const promoting = { session, lessonId: first.id, action: "promote", reason: "approved" };
  await peer.decideLesson({ ...promoting, mac: signLessonDecisionRequest(promoting, SECRET) });
  await peer.ingest(ingestRequest(session, bundle({ bundleId: stableId("two") })));
  assert.equal((await peer.listLessons({ session })).items.length, 1, "validated/promoted exact claim deduplicates");
  await peer.ingest(ingestRequest(session, bundle({ bundleId: stableId("three") })));
  const page = await peer.listLessons({ session });
  assert.equal(page.items.length, 2, "reworded claim remains distinct");
  const successor = page.items.find((lesson) => lesson.id !== first.id);
  const successorValidating = { session, lessonId: successor.id, action: "begin_validation", reason: "review successor" };
  await peer.decideLesson({ ...successorValidating, mac: signLessonDecisionRequest(successorValidating, SECRET) });
  const successorPromoting = { session, lessonId: successor.id, action: "promote", reason: "approved successor" };
  await peer.decideLesson({ ...successorPromoting, mac: signLessonDecisionRequest(successorPromoting, SECRET) });
  const supersede = { session, lessonId: first.id, action: "supersede", reason: "newer lesson", successorLessonId: successor.id };
  await peer.decideLesson({ ...supersede, mac: signLessonDecisionRequest(supersede, SECRET) });
  assert.equal((await peer.getLesson({ session, lessonId: successor.id })).supersedes, first.id);
  await assert.rejects(peer.listLessons({ session, cursor: "missing" }), /cursor is invalid/i);
  now = "2026-07-27T12:00:01.000Z";
  const expired = await peer.getLesson({ session, lessonId: successor.id });
  const persisted = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.equal(expired.state, "expired");
  assert.equal(persisted.lessons.find((lesson) => lesson.id === successor.id).tombstone.at, expired.tombstone.at);
});

test("unsupported lineage remains sealed after retention removes its source bundle", async () => {
  let now = NOW;
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: "Expiring lineage", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] }] });
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 }, now: () => new Date(now) });
  await peer.ingest(ingestRequest(session, bundle({ retention: { expiresAt: "2026-07-27T12:00:00.001Z" } })));
  const lessonId = (await peer.listLessons({ session })).items[0].id;
  now = "2026-07-27T12:00:01.000Z";
  assert.equal((await peer.getLesson({ session, lessonId })).state, "unsupported");
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.lessons[0].supportingEvidenceIds = ["not a valid evidence id"];
  await writeFile(statePath, JSON.stringify(state), "utf8");
  await assert.rejects(peer.listLessons({ session }), /invalid or tampered/i);
});

test("a successor with preserved supersession lineage cannot replace a second target", async () => {
  const claims = ["First", "Second", "Third"];
  let call = 0;
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: claims[call++], confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [] }] });
  const { peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  for (const id of ["first", "second", "third"]) await peer.ingest(ingestRequest(session, bundle({ bundleId: stableId(id) })));
  const lessons = await listLessonsEventually(peer, session, 3);
  for (const lesson of lessons) {
    const validate = { session, lessonId: lesson.id, action: "begin_validation", reason: `validate ${lesson.id}` };
    await peer.decideLesson({ ...validate, mac: signLessonDecisionRequest(validate, SECRET) });
    const promote = { session, lessonId: lesson.id, action: "promote", reason: `promote ${lesson.id}` };
    await peer.decideLesson({ ...promote, mac: signLessonDecisionRequest(promote, SECRET) });
  }
  const first = lessons[0], second = lessons[1], successor = lessons[2];
  const initial = { session, lessonId: first.id, action: "supersede", reason: "first replacement", successorLessonId: successor.id };
  await peer.decideLesson({ ...initial, mac: signLessonDecisionRequest(initial, SECRET) });
  const reuse = { session, lessonId: second.id, action: "supersede", reason: "second replacement", successorLessonId: successor.id };
  await assert.rejects(peer.decideLesson({ ...reuse, mac: signLessonDecisionRequest(reuse, SECRET) }), /unused promoted successor/i);
  assert.equal((await peer.getLesson({ session, lessonId: successor.id })).supersedes, first.id);
});
