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

test("promoted recall snapshots freeze complete lineage, use echoes exact subsets, and rivalry stays separate", async () => {
  const claims = ["First promoted lesson", "Second promoted lesson"];
  let call = 0;
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: claims[call++], confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [], allowedRecallScopes: [{ role: "implement", profile: "full", taskClass: "build" }] }] });
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 } });
  for (const id of ["recall-first", "recall-second"]) await peer.ingest(ingestRequest(session, bundle({ bundleId: stableId(id) })));
  const lessons = await listLessonsEventually(peer, session, 2);
  for (const lesson of lessons) {
    const validating = { session, lessonId: lesson.id, action: "begin_validation", reason: "review" };
    await peer.decideLesson({ ...validating, mac: signLessonDecisionRequest(validating, SECRET) });
    const promoting = { session, lessonId: lesson.id, action: "promote", reason: "approved" };
    await peer.decideLesson({ ...promoting, mac: signLessonDecisionRequest(promoting, SECRET) });
  }
  const scope = { role: "implement", profile: "full", taskClass: "build" };
  const denied = await peer.recallPromoted({ session, scope: { role: "review", profile: "full", taskClass: "build" }, expiresAt: "2026-07-27T13:00:00.000Z" });
  assert.equal(denied.lessons.length, 0, "scope policy filters lessons before snapshot construction");
  const snapshot = await peer.recallPromoted({ session, scope, expiresAt: "2026-07-27T13:00:00.000Z" });
  assert.equal(snapshot.lessons.length, 2);
  assert.deepEqual(snapshot.lessons.map((lesson) => lesson.lessonId), [...lessons.map((lesson) => lesson.id)].sort());
  assert.deepEqual(Object.keys(snapshot.lessons[0]).sort(), ["bundleId", "counterevidenceIds", "eventLineage", "lessonId", "supportingEvidenceIds", "terminalEvent"]);
  assert.ok(snapshot.lessons[0].eventLineage.some((event) => event.id === snapshot.lessons[0].terminalEvent.id));
  assert.match(snapshot.snapshotMac, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(snapshot), /First promoted lesson|approved|Validation passed/);

  const use = { session, snapshotId: snapshot.snapshotId, snapshotDigest: snapshot.snapshotDigest, useId: "use-1", consultedLessonIds: [snapshot.lessons[1].lessonId] };
  const firstEcho = await peer.recordRecallUse({ ...use, mac: signRecallUseRequest(use, SECRET) });
  const fresh = await peer.handshake(handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174087" }));
  const replay = { ...use, session: fresh };
  assert.deepEqual(await peer.recordRecallUse({ ...replay, mac: signRecallUseRequest(replay, SECRET) }), firstEcho);
  const distinctUse = { ...use, useId: "use-2" };
  assert.notEqual((await peer.recordRecallUse({ ...distinctUse, mac: signRecallUseRequest(distinctUse, SECRET) })).echoId, firstEcho.echoId);
  const invalidUse = { ...use, useId: "invalid-use", consultedLessonIds: ["lesson-not-served"] };
  await assert.rejects(peer.recordRecallUse({ ...invalidUse, mac: signRecallUseRequest(invalidUse, SECRET) }), /exact snapshot subset/i);

  const rivalry = { session, experimentId: "experiment-1", controlArmId: "control-1", snapshotId: snapshot.snapshotId, snapshotDigest: snapshot.snapshotDigest };
  const capsule = await peer.createRivalryCapsule({ ...rivalry, mac: signRivalryCapsuleRequest(rivalry, SECRET) });
  assert.deepEqual(await peer.createRivalryCapsule({ ...rivalry, mac: signRivalryCapsuleRequest(rivalry, SECRET) }), capsule);
  const attribution = await peer.getRecallAttribution({ session, echoId: firstEcho.echoId });
  assert.equal(attribution.snapshot.snapshotDigest, snapshot.snapshotDigest);
  assert.deepEqual(attribution.consultedLessonIds, [snapshot.lessons[1].lessonId]);
  assert.deepEqual(attribution.rivalryCapsules.map((item) => item.capsuleId), [capsule.capsuleId]);
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  assert.deepEqual(await restarted.getRecallAttribution({ session: fresh, echoId: firstEcho.echoId }), attribution, "restart preserves frozen snapshot and exact attribution identities");
  const superseding = { session: fresh, lessonId: lessons[0].id, action: "supersede", reason: "frozen snapshot survives lifecycle", successorLessonId: lessons[1].id };
  await peer.decideLesson({ ...superseding, mac: signLessonDecisionRequest(superseding, SECRET) });
  const afterSupersession = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  assert.deepEqual((await afterSupersession.getRecallAttribution({ session: fresh, echoId: firstEcho.echoId })).snapshot, snapshot, "later supersession cannot mutate or invalidate a frozen snapshot");
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const persistedText = await readFile(statePath, "utf8");
  const persisted = JSON.parse(persistedText);
  assert.equal(persisted.version, 6);
  assert.equal(persisted.recallUseEchoes.length, 2);
  assert.equal(persisted.rivalryCapsules.length, 1);
  const scopeTampered = structuredClone(persisted);
  scopeTampered.lessons[0].allowedRecallScopes = [{ role: "review", profile: "full", taskClass: "build" }];
  await writeFile(statePath, JSON.stringify(scopeTampered), "utf8");
  await assert.rejects(createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) }).listLessons({ session: fresh }), /invalid or tampered/i, "scope authorization policy is sealed in lesson lineage");
  const snapshotTampered = structuredClone(persisted);
  const sealedSnapshot = snapshotTampered.recallSnapshots.find((item) => item.lessons.length > 0);
  sealedSnapshot.lessons[0].eventLineage[0].digest = "0".repeat(64);
  sealedSnapshot.snapshotDigest = createHash("sha256").update(JSON.stringify(sealedSnapshot), "utf8").digest("hex");
  await writeFile(statePath, JSON.stringify(snapshotTampered), "utf8");
  await assert.rejects(createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) }).getRecallAttribution({ session: fresh, echoId: firstEcho.echoId }), /invalid or tampered/i, "snapshot MAC seals body changes even if a public digest is replaced");
});

test("v1 promoted recall rejects rather than signing a silently truncated top-K", async () => {
  const claims = ["First bounded lesson", "Second bounded lesson", "Third bounded lesson"];
  let call = 0;
  const scope = { role: "implement", profile: "full", taskClass: "build" };
  const extractor = async () => ({
    schema: "memory-manager.lesson-candidates/v1",
    candidates: [{
      claim: claims[call++],
      confidence: "high",
      causalStrength: "observed",
      supportingEvidenceIds: ["observation-1"],
      counterevidenceIds: [],
      allowedRecallScopes: [scope]
    }]
  });
  const { peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    maxRecallLessons: 2
  });
  for (const id of ["bounded-first", "bounded-second", "bounded-third"]) {
    await peer.ingest(ingestRequest(session, bundle({ bundleId: stableId(id) })));
  }
  const lessons = await listLessonsEventually(peer, session, 3);
  for (const lesson of lessons) {
    for (const action of ["begin_validation", "promote"]) {
      const request = { session, lessonId: lesson.id, action, reason: "bounded recall setup" };
      await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
    }
  }
  await assert.rejects(
    peer.recallPromoted({ session, scope, expiresAt: "2026-07-27T13:00:00.000Z" }),
    /complete v1 recall snapshot exceeds configured lesson limit/i
  );
});

test("recall attribution has dedicated cardinality limits before aggregate storage is exhausted", async () => {
  const scope = { role: "implement", profile: "full", taskClass: "build" };
  const extractor = async () => ({
    schema: "memory-manager.lesson-candidates/v1",
    candidates: [{
      claim: "Bound attribution independently from aggregate state bytes.",
      confidence: "high",
      causalStrength: "observed",
      supportingEvidenceIds: ["observation-1"],
      counterevidenceIds: [],
      allowedRecallScopes: [scope]
    }]
  });
  const { peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    maxRecallSnapshots: 1,
    maxAttributionRecords: 3
  });
  await peer.ingest(ingestRequest(session));
  const lesson = (await peer.listLessons({ session })).items[0];
  for (const action of ["begin_validation", "promote"]) {
    const request = { session, lessonId: lesson.id, action, reason: "attribution quota setup" };
    await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  }
  const snapshot = await peer.recallPromoted({ session, scope, expiresAt: "2026-07-27T13:00:00.000Z" });
  await assert.rejects(
    peer.recallPromoted({ session, scope, expiresAt: "2026-07-27T14:00:00.000Z" }),
    /snapshot quota/i
  );
  const use = { session, snapshotId: snapshot.snapshotId, snapshotDigest: snapshot.snapshotDigest, useId: "bounded-use", consultedLessonIds: [lesson.id] };
  await peer.recordRecallUse({ ...use, mac: signRecallUseRequest(use, SECRET) });
  const rivalry = { session, experimentId: "bounded-experiment", controlArmId: "bounded-control", snapshotId: snapshot.snapshotId, snapshotDigest: snapshot.snapshotDigest };
  await peer.createRivalryCapsule({ ...rivalry, mac: signRivalryCapsuleRequest(rivalry, SECRET) });
  const extraUse = { ...use, useId: "bounded-use-extra" };
  await assert.rejects(
    peer.recordRecallUse({ ...extraUse, mac: signRecallUseRequest(extraUse, SECRET) }),
    /attribution quota/i
  );
});

test("recall attribution reserves an independent canonical-byte budget for unrelated ingest", async () => {
  const scope = { role: "implement", profile: "full", taskClass: "build" };
  const extractor = async () => ({
    schema: "memory-manager.lesson-candidates/v1",
    candidates: [{
      claim: "Bound attribution bytes independently from aggregate state bytes.",
      confidence: "high",
      causalStrength: "observed",
      supportingEvidenceIds: ["observation-1"],
      counterevidenceIds: [],
      allowedRecallScopes: [scope]
    }]
  });
  const { peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    maxAttributionBytes: 2_000
  });
  await peer.ingest(ingestRequest(session));
  const lesson = (await peer.listLessons({ session })).items[0];
  for (const action of ["begin_validation", "promote"]) {
    const request = { session, lessonId: lesson.id, action, reason: "attribution byte quota setup" };
    await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  }
  const snapshot = await peer.recallPromoted({ session, scope, expiresAt: "2026-07-27T13:00:00.000Z" });
  let lastAccepted;
  let rejected;
  for (let index = 0; index < 20; index += 1) {
    const use = {
      session,
      snapshotId: snapshot.snapshotId,
      snapshotDigest: snapshot.snapshotDigest,
      useId: `byte-budget-use-${index}`,
      consultedLessonIds: [lesson.id]
    };
    try {
      lastAccepted = { request: use, echo: await peer.recordRecallUse({ ...use, mac: signRecallUseRequest(use, SECRET) }) };
    } catch (error) {
      rejected = error;
      break;
    }
  }
  assert.match(String(rejected), /attribution byte quota/i);
  assert.ok(lastAccepted);
  assert.deepEqual(
    await peer.recordRecallUse({ ...lastAccepted.request, mac: signRecallUseRequest(lastAccepted.request, SECRET) }),
    lastAccepted.echo,
    "exact replay remains valid at the byte limit"
  );
  const unrelated = bundle({ bundleId: stableId("unrelated-after-attribution-budget") });
  assert.equal((await peer.ingest(ingestRequest(session, unrelated))).bundleId, unrelated.bundleId);
});

test("rivalry capsules consume the independent canonical-byte budget", async () => {
  const scope = { role: "implement", profile: "full", taskClass: "build" };
  const extractor = async () => ({
    schema: "memory-manager.lesson-candidates/v1",
    candidates: [{
      claim: "Bound rivalry attribution bytes independently from aggregate state bytes.",
      confidence: "high",
      causalStrength: "observed",
      supportingEvidenceIds: ["observation-1"],
      counterevidenceIds: [],
      allowedRecallScopes: [scope]
    }]
  });
  const { peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    maxAttributionBytes: 2_000,
    maxAttributionRecords: 100
  });
  await peer.ingest(ingestRequest(session));
  const lesson = (await peer.listLessons({ session })).items[0];
  for (const action of ["begin_validation", "promote"]) {
    const request = { session, lessonId: lesson.id, action, reason: "rivalry byte quota setup" };
    await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  }
  const snapshot = await peer.recallPromoted({ session, scope, expiresAt: "2026-07-27T13:00:00.000Z" });
  let accepted = 0;
  let rejected;
  for (let index = 0; index < 20; index += 1) {
    const rivalry = {
      session,
      experimentId: `byte-budget-experiment-${index}`,
      controlArmId: `byte-budget-control-${index}`,
      snapshotId: snapshot.snapshotId,
      snapshotDigest: snapshot.snapshotDigest
    };
    try {
      await peer.createRivalryCapsule({ ...rivalry, mac: signRivalryCapsuleRequest(rivalry, SECRET) });
      accepted += 1;
    } catch (error) {
      rejected = error;
      break;
    }
  }
  assert.ok(accepted > 0);
  assert.match(String(rejected), /attribution byte quota/i);
  const unrelated = bundle({ bundleId: stableId("unrelated-after-rivalry-byte-budget") });
  assert.equal((await peer.ingest(ingestRequest(session, unrelated))).bundleId, unrelated.bundleId);
});

test("recall snapshots remain attributable after expiry but reject new use echoes", async () => {
  let now = NOW;
  const extractor = async () => ({ schema: "memory-manager.lesson-candidates/v1", candidates: [{ claim: "Expiring recall", confidence: "high", causalStrength: "observed", supportingEvidenceIds: ["observation-1"], counterevidenceIds: [], allowedRecallScopes: [{ role: "implement", profile: "full", taskClass: "build" }] }] });
  const { dataDir, peer, session } = await peerFixture({ extractor, extractorVersion: "extractor-1", extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 }, now: () => new Date(now) });
  await peer.ingest(ingestRequest(session));
  const lesson = (await peer.listLessons({ session })).items[0];
  for (const action of ["begin_validation", "promote"]) {
    const request = { session, lessonId: lesson.id, action, reason: "review" };
    await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  }
  const snapshot = await peer.recallPromoted({ session, scope: { role: "implement", profile: "full", taskClass: "build" }, expiresAt: "2026-07-27T12:00:00.001Z" });
  const beforeExpiry = { session, snapshotId: snapshot.snapshotId, snapshotDigest: snapshot.snapshotDigest, useId: "before-expiry", consultedLessonIds: [] };
  const firstEcho = await peer.recordRecallUse({ ...beforeExpiry, mac: signRecallUseRequest(beforeExpiry, SECRET) });
  now = "2026-07-27T12:00:01.000Z";
  assert.deepEqual(await peer.recordRecallUse({ ...beforeExpiry, mac: signRecallUseRequest(beforeExpiry, SECRET) }), firstEcho, "expiry permits idempotent use retry");
  const use = { ...beforeExpiry, useId: "after-expiry" };
  await assert.rejects(peer.recordRecallUse({ ...use, mac: signRecallUseRequest(use, SECRET) }), /missing or expired/i);
  now = NOW;
  const rivalry = { session, experimentId: "expiry-experiment", controlArmId: "expiry-control", snapshotId: snapshot.snapshotId, snapshotDigest: snapshot.snapshotDigest };
  const capsule = await peer.createRivalryCapsule({ ...rivalry, mac: signRivalryCapsuleRequest(rivalry, SECRET) });
  now = "2026-07-27T12:00:01.000Z";
  assert.deepEqual(await peer.createRivalryCapsule({ ...rivalry, mac: signRivalryCapsuleRequest(rivalry, SECRET) }), capsule, "expiry permits idempotent capsule retry");
  const newRivalry = { ...rivalry, experimentId: "after-expiry-experiment" };
  await assert.rejects(peer.createRivalryCapsule({ ...newRivalry, mac: signRivalryCapsuleRequest(newRivalry, SECRET) }), /missing or expired/i);
  const stored = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.equal(stored.recallSnapshots.length, 1, "expired snapshots remain durable attribution lineage");
});

test("expired attribution groups compact only after their configured retention window", async () => {
  let now = NOW;
  const scope = { role: "implement", profile: "full", taskClass: "build" };
  const extractor = async () => ({
    schema: "memory-manager.lesson-candidates/v1",
    candidates: [{
      claim: "Retained attribution eventually compacts as one lineage group.",
      confidence: "high",
      causalStrength: "observed",
      supportingEvidenceIds: ["observation-1"],
      counterevidenceIds: [],
      allowedRecallScopes: [scope]
    }]
  });
  const { dataDir, peer, session } = await peerFixture({
    extractor,
    extractorVersion: "extractor-1",
    extractorBenchmark: { claimSupportPrecision: 1, usefulLessonRecall: 1, unsupportedClaimRejection: 1 },
    attributionRetentionMs: 10,
    now: () => new Date(now)
  });
  await peer.ingest(ingestRequest(session));
  const lesson = (await peer.listLessons({ session })).items[0];
  for (const action of ["begin_validation", "promote"]) {
    const request = { session, lessonId: lesson.id, action, reason: "retention setup" };
    await peer.decideLesson({ ...request, mac: signLessonDecisionRequest(request, SECRET) });
  }
  await assert.rejects(
    peer.recallPromoted({ session, scope, expiresAt: "2028-07-27T12:00:00.000Z" }),
    /bounded future/i,
    "caller-chosen expiry cannot bypass attribution retention with an effectively permanent snapshot"
  );
  const snapshot = await peer.recallPromoted({ session, scope, expiresAt: "2026-07-27T12:00:00.001Z" });
  const use = { session, snapshotId: snapshot.snapshotId, snapshotDigest: snapshot.snapshotDigest, useId: "retained-use", consultedLessonIds: [lesson.id] };
  await peer.recordRecallUse({ ...use, mac: signRecallUseRequest(use, SECRET) });
  const rivalry = { session, experimentId: "retained-experiment", controlArmId: "retained-control", snapshotId: snapshot.snapshotId, snapshotDigest: snapshot.snapshotDigest };
  await peer.createRivalryCapsule({ ...rivalry, mac: signRivalryCapsuleRequest(rivalry, SECRET) });

  now = "2026-07-27T12:00:00.005Z";
  await peer.listLessons({ session });
  let stored = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.deepEqual(
    [stored.recallSnapshots.length, stored.recallUseEchoes.length, stored.rivalryCapsules.length],
    [1, 1, 1],
    "attribution remains complete inside the retention window"
  );

  now = "2026-07-27T12:00:00.012Z";
  await peer.listLessons({ session });
  stored = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.deepEqual(
    [stored.recallSnapshots.length, stored.recallUseEchoes.length, stored.rivalryCapsules.length],
    [0, 0, 0],
    "snapshot, echoes, and rivalry capsules compact together"
  );
});
