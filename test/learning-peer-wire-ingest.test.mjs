import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

test("MM executes the language-neutral producer vector through handshake and durable ingest", async () => {
  const fixture = JSON.parse(
    await readFile(new URL("./fixtures/learning-peer-wire-v1.json", import.meta.url), "utf8")
  );
  assert.equal(
    signIngestRequest(fixture.sessionId, fixture.bundle, fixture.secret),
    fixture.ingestMac,
    "the language-neutral producer vector remains valid independently of the live handshake session"
  );
  const dataDir = await mkdtemp(join(tmpdir(), "mm-learning-peer-wire-"));
  try {
    const peer = createLearningPeer({
      dataDir,
      connection: fixture.connection,
      resolveSecret: async () => fixture.secret,
      now: () => new Date(NOW)
    });
    const session = await peer.handshake(fixture.handshake);
    const receipt = await peer.ingest({
      session,
      bundle: fixture.bundle,
      mac: signIngestRequest(session.sessionId, fixture.bundle, fixture.secret)
    });
    assert.deepEqual(receipt, fixture.receipt);
    assert.equal(verifyDeliveryReceipt(receipt, fixture.secret), true);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("authenticated handshake is bound, fresh, and one-time", async () => {
  const { peer } = await peerFixture();
  await assert.rejects(peer.handshake(handshakeRequest()), /already used/i);
  await peer.handshake(handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174001" }));
  await assert.rejects(peer.handshake(handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174002", sentAt: "2026-07-27T11:54:59.999Z" })), /freshness/i);
  await assert.rejects(peer.handshake(handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174003", project: "wrong-project" })), /authentication failed|project/i);
});

test("ingest requires a MAC over this session and exact bundle", async () => {
  const { peer, session } = await peerFixture();
  await assert.rejects(peer.ingest(ingestRequest(session, bundle(), "0".repeat(64))), /authentication failed/i);
  const signed = ingestRequest(session);
  const modified = bundle({ observations: [{ id: "observation-1", kind: "verification", text: "Modified without a matching MAC." }] });
  await assert.rejects(peer.ingest({ ...signed, bundle: modified }), /authentication failed/i);
});

test("at-least-once delivery restores the exact signed receipt after restart and consumer upgrade", async () => {
  const { dataDir, peer, session } = await peerFixture({ consumerVersion: "0.1.0" });
  const request = ingestRequest(session);
  const first = await peer.ingest(request);
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW), consumerVersion: "0.2.0" });
  const replay = await restarted.ingest(request);
  assert.deepEqual(replay, first);
  assert.equal(verifyDeliveryReceipt(first, SECRET), true);
  const persisted = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.equal(persisted.records.length, 1);
  assert.equal(persisted.records[0].bundle.payloadDigest, first.payloadDigest);
});

test("same ID conflict and unknown nested fields quarantine without receipts", async () => {
  const { dataDir, peer, session } = await peerFixture();
  await peer.ingest(ingestRequest(session));
  const conflict = bundle({ observations: [{ id: "observation-1", kind: "verification", text: "Validation failed." }] });
  await assert.rejects(peer.ingest(ingestRequest(session, conflict)), /different digest|quarantined/i);
  const rawField = bundle({ artifacts: [{ id: "summary", digest: "d".repeat(64), rawToolOutput: "forbidden" }] });
  await assert.rejects(peer.ingest(ingestRequest(session, rawField)), /invalid/i);
  const quarantine = JSON.parse(await readFile(join(dataDir, "learning-peer-quarantine.jsonl"), "utf8"));
  assert.equal(quarantine.records[0].reason, "bundle_id_digest_conflict");
  assert.doesNotMatch(JSON.stringify(quarantine), /Validation failed|rawToolOutput/);
});

test("allowlisted evidence rejects credentials, account PII, absolute paths, and raw arguments even in status sentences", async () => {
  const { peer, session } = await peerFixture();
  for (const [suffix, text] of [
    ["aws", "AKIAIOSFODNN7EXAMPLE"], ["email", "operator@example.com"], ["posix", "/usr/local/data"],
    ["unc", "\\\\server\\share\\data"], ["raw", "Raw tool arguments accepted"],
    ["aws-status", "Targeted AKIAIOSFODNN7EXAMPLE passed."], ["raw-status", "Targeted Raw tool arguments passed."]
  ]) {
    const invalid = bundle({ bundleId: stableId(`MMACP1-T01/${suffix}`), observations: [{ id: "observation-1", kind: "verification", text }] });
    await assert.rejects(peer.ingest(ingestRequest(session, invalid)), /invalid/i);
  }
});

test("evidence kind is an allowlisted enum for observations and counterevidence", async () => {
  const { dataDir, peer, session } = await peerFixture();
  for (const field of ["observations", "counterevidence"]) {
    for (const [suffix, kind] of [
      ["aws", "AKIAIOSFODNN7EXAMPLE"], ["email", "operator@example.com"],
      ["posix", "/usr/local/data"], ["raw", "Raw tool arguments"]
    ]) {
      const invalid = bundle({
        bundleId: stableId(`MMACP1-T01/${field}-${suffix}`),
        [field]: [{ id: "evidence-1", kind, text: "Validation passed." }]
      });
      await assert.rejects(peer.ingest(ingestRequest(session, invalid)), /invalid/i);
    }
  }
  const state = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  const quarantine = JSON.parse(await readFile(join(dataDir, "learning-peer-quarantine.jsonl"), "utf8"));
  assert.equal(state.records.length, 0);
  assert.doesNotMatch(JSON.stringify(quarantine), /AKIAIOSFODNN7EXAMPLE|operator@example\.com|\/usr\/local|Raw tool arguments/);
});

test("the declared evidence kind enum is accepted on both evidence channels", async () => {
  assert.deepEqual(LEARNING_EVIDENCE_KINDS, [
    "action", "build", "check", "gate", "review", "terminal", "test", "validation", "verification"
  ]);
  const { peer, session } = await peerFixture();
  for (const field of ["observations", "counterevidence"]) {
    for (const kind of LEARNING_EVIDENCE_KINDS) {
      const value = bundle({
        bundleId: stableId(`MMACP1-T01/${field}-${kind}`),
        [field]: [{ id: "evidence-1", kind, text: "Validation passed." }]
      });
      await peer.ingest(ingestRequest(session, value));
    }
  }
  const digestId = "e".repeat(64);
  const digestBundle = bundle({
    bundleId: "f".repeat(64),
    terminal: { disposition: "success", occurredAt: NOW, eventId: digestId },
    eventLineage: [{ id: digestId, digest: "a".repeat(64) }],
    artifacts: [{ id: digestId, digest: "d".repeat(64) }],
    observations: [{ id: digestId, kind: "verification", text: "Validation passed." }]
  });
  await peer.ingest(ingestRequest(session, digestBundle));
});

test("identifier fields reject credentials and Windows absolute paths without persisting them", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const idFields = {
    bundle: (id) => ({ bundleId: id }),
    terminal: (id) => ({ terminal: { disposition: "success", occurredAt: NOW, eventId: id } }),
    lineage: (id) => ({ eventLineage: [{ id, digest: "a".repeat(64) }] }),
    artifact: (id) => ({ artifacts: [{ id, digest: "d".repeat(64) }] }),
    observation: (id) => ({ observations: [{ id, kind: "verification", text: "Validation passed." }] }),
    counterevidence: (id) => ({ counterevidence: [{ id, kind: "verification", text: "Validation failed." }] })
  };
  for (const [field, makeOverride] of Object.entries(idFields)) {
    for (const [suffix, id] of [
      ["aws", "AKIAIOSFODNN7EXAMPLE"], ["gitlab", "glpat-abcdefghijklmnopqrstuvwxyz"],
      ["npm", "npm_abcdefghijklmnopqrstuvwxyz123456"], ["ssn", "123-45-6789"],
      ["phone", "555-123-4567"], ["path", "C:/Users/operator/data"], ["file-uri", "file:///C:/Users/operator/data"]
    ]) {
      const invalid = bundle({ bundleId: stableId(`MMACP1-T01/${field}-${suffix}`), ...makeOverride(id) });
      await assert.rejects(peer.ingest(ingestRequest(session, invalid)), /invalid/i);
    }
  }
  const state = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  const quarantine = JSON.parse(await readFile(join(dataDir, "learning-peer-quarantine.jsonl"), "utf8"));
  assert.equal(state.records.length, 0);
  assert.doesNotMatch(JSON.stringify(quarantine), /AKIAIOSFODNN7EXAMPLE|glpat-|npm_|123-45-6789|555-123-4567|C:\/Users/);
});

test("untrusted bundles are bounded before canonical digest traversal", async () => {
  const { peer, session } = await peerFixture();
  const invalid = bundle();
  let untrustedReads = 0;
  Object.defineProperty(invalid, "rawToolOutput", {
    enumerable: true,
    get() {
      untrustedReads += 1;
      throw new Error("untrusted field must not be traversed");
    }
  });
  await assert.rejects(
    peer.ingest({ session, bundle: invalid, mac: "0".repeat(64) }),
    /authentication failed|invalid/i
  );
  assert.equal(untrustedReads, 0);
});

test("connection, session, and retention are revalidated inside the write lock", async () => {
  for (const scenario of [
    {
      name: "connection",
      before: "2026-07-27T12:00:00.000Z",
      after: "2026-07-27T12:00:00.100Z",
      options: { connection: connection({ expiresAt: "2026-07-27T12:00:00.050Z" }) },
      value: bundle()
    },
    {
      name: "retention",
      before: "2026-07-27T12:00:00.000Z",
      after: "2026-07-27T12:00:00.100Z",
      options: { connection: connection({ expiresAt: "2027-07-28T00:00:00.000Z" }) },
      value: bundle({ retention: { expiresAt: "2026-07-27T12:00:00.050Z" } })
    }
  ]) {
    let ingesting = false;
    let ingestNowCalls = 0;
    const now = () => new Date(!ingesting || ++ingestNowCalls <= 3 ? scenario.before : scenario.after);
    const { dataDir, peer, session } = await peerFixture({ ...scenario.options, now });
    ingesting = true;
    await assert.rejects(peer.ingest(ingestRequest(session, scenario.value)), /inactive|expired|session|retention/i, scenario.name);
    const state = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
    assert.equal(state.records.length, 0, scenario.name);
  }
});

test("handshake authority and freshness are revalidated inside the write lock", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mm-learning-peer-"));
  let nowCalls = 0;
  const peer = createLearningPeer({
    dataDir,
    connection: connection({ expiresAt: "2026-07-27T12:00:00.050Z" }),
    resolveSecret: async () => SECRET,
    now: () => new Date(++nowCalls <= 2 ? NOW : "2026-07-27T12:00:00.100Z")
  });
  await assert.rejects(peer.handshake(handshakeRequest()), /inactive|expired|freshness/i);
  await assert.rejects(readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"), /ENOENT/);
});

test("untrusted handshake arrays are bounded before authentication traversal", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mm-learning-peer-"));
  const peer = createLearningPeer({
    dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW)
  });
  let schemaReads = 0;
  const oversizedSchemas = new Proxy(Array.from({ length: 101 }, () => LEARNING_BUNDLE_SCHEMA), {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) schemaReads += 1;
      return Reflect.get(target, property, receiver);
    }
  });
  const request = handshakeRequest();
  request.bundleSchemas = oversizedSchemas;
  await assert.rejects(peer.handshake(request), /authentication failed/i);
  assert.equal(schemaReads, 0);
});

test("handshake nonce uses a closed non-sensitive identifier grammar", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mm-learning-peer-"));
  const peer = createLearningPeer({
    dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW)
  });
  for (const nonce of [
    "AKIAIOSFODNN7EXAMPLE", "glpat-abcdefghijklmnopqrstuvwxyz", "npm_abcdefghijklmnopqrstuvwxyz123456",
    "123-45-6789", "555-123-4567", "C:/Users/operator/data", "file:///C:/Users/operator/data"
  ]) {
    await assert.rejects(peer.handshake(handshakeRequest({ nonce })), /authentication failed/i);
  }
  await assert.rejects(readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"), /ENOENT/);
});

test("durable timestamps require canonical UTC ISO strings without comment payloads", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const credentialDate = "Mon, 27 Jul 2026 12:00:00 GMT (AKIAIOSFODNN7EXAMPLE)";
  const pathDate = "Thu, 27 Aug 2026 12:00:00 GMT (C:/Users/operator)";
  const badTerminal = bundle({
    bundleId: stableId("MMACP1-T01/bad-terminal-date"),
    terminal: { disposition: "success", occurredAt: credentialDate, eventId: "terminal-1" }
  });
  const badRetention = bundle({
    bundleId: stableId("MMACP1-T01/bad-retention-date"),
    retention: { expiresAt: pathDate }
  });
  await assert.rejects(peer.ingest(ingestRequest(session, badTerminal)), /invalid/i);
  await assert.rejects(peer.ingest(ingestRequest(session, badRetention)), /invalid/i);
  await assert.rejects(
    peer.handshake(handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174006", sentAt: credentialDate })),
    /authentication failed/i
  );
  const state = await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8");
  const quarantine = await readFile(join(dataDir, "learning-peer-quarantine.jsonl"), "utf8");
  assert.doesNotMatch(`${state}${quarantine}`, /AKIAIOSFODNN7EXAMPLE|C:\/Users/);
});

test("authenticated handshake and bundle inputs are snapshotted before lock waits", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const lockPath = join(dataDir, ".learning-peer-ingest.lock");
  const holdLock = async () => {
    await mkdir(lockPath);
    await writeFile(join(lockPath, "meta.json"), JSON.stringify({ pid: process.pid, createdAt: NOW }), "utf8");
  };
  const releaseLock = () => rm(lockPath, { recursive: true, force: true });

  await holdLock();
  const handshake = handshakeRequest({ nonce: "123e4567-e89b-42d3-a456-426614174004" });
  const pendingHandshake = peer.handshake(handshake);
  await new Promise((resolve) => setTimeout(resolve, 25));
  handshake.nonce = "123e4567-e89b-42d3-a456-426614174005";
  await releaseLock();
  await pendingHandshake;

  await holdLock();
  const request = ingestRequest(session);
  const originalText = request.bundle.observations[0].text;
  const pendingIngest = peer.ingest(request);
  await new Promise((resolve) => setTimeout(resolve, 25));
  request.bundle.observations[0].text = "Validation failed.";
  await releaseLock();
  const receipt = await pendingIngest;

  const state = JSON.parse(await readFile(join(dataDir, "learning-peer-ingest.json"), "utf8"));
  assert.equal(state.usedHandshakeNonces.at(-1).nonce, "123e4567-e89b-42d3-a456-426614174004");
  assert.equal(state.records[0].bundle.observations[0].text, originalText);
  assert.equal(canonicalBundleDigest(state.records[0].bundle), receipt.payloadDigest);
});

test("stale lock recovery never steals from a live owner but reclaims a dead owner", async () => {
  const { dataDir, peer } = await peerFixture();
  const lockPath = join(dataDir, ".learning-peer-ingest.lock");
  await mkdir(lockPath);
  await writeFile(join(lockPath, "meta.json"), JSON.stringify({ pid: process.pid, createdAt: NOW }), "utf8");
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);
  assert.equal(await peer.stealStaleLock(), false);
  assert.equal((await stat(lockPath)).isDirectory(), true);
  await writeFile(join(lockPath, "meta.json"), JSON.stringify({ pid: 2_147_483_647, createdAt: NOW }), "utf8");
  await utimes(lockPath, old, old);
  assert.equal(await peer.stealStaleLock(), true);
  await assert.rejects(stat(lockPath), /ENOENT/);
  await mkdir(lockPath);
  await utimes(lockPath, old, old);
  assert.equal(await peer.stealStaleLock(), false);
  assert.equal((await stat(lockPath)).isDirectory(), true);
});

test("tampered durable state fails closed rather than replaying an unverifiable receipt", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const request = ingestRequest(session);
  await peer.ingest(request);
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.records[0].bundle.observations[0].text = "tampered";
  await writeFile(statePath, JSON.stringify(state), "utf8");
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  await assert.rejects(restarted.ingest(request), /invalid or tampered|cannot be read safely/i);
});

test("duplicated durable bundle IDs fail closed rather than weakening deduplication", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const request = ingestRequest(session);
  await peer.ingest(request);
  const statePath = join(dataDir, "learning-peer-ingest.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.records.push(structuredClone(state.records[0]));
  await writeFile(statePath, JSON.stringify(state), "utf8");
  const restarted = createLearningPeer({ dataDir, connection: connection(), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  await assert.rejects(restarted.ingest(request), /invalid or tampered|cannot be read safely/i);
});

test("retention, aggregate store quota, and bounded quarantine reject without receipt or growth", async () => {
  const { dataDir, peer, session } = await peerFixture({ maxRecords: 1, maxStateBytes: 10_000, maxQuarantineRecords: 1, maxQuarantineBytes: 1_000 });
  const expired = bundle({ bundleId: stableId("MMACP1-T01/expired"), retention: { expiresAt: "2026-07-27T11:59:59.999Z" } });
  await assert.rejects(peer.ingest(ingestRequest(session, expired)), /retention.*expired/i);
  const quarantinePath = join(dataDir, "learning-peer-quarantine.jsonl");
  const sizeAtQuota = (await stat(quarantinePath)).size;
  const forbidden = bundle({ bundleId: stableId("MMACP1-T01/forbidden"), observations: [{ id: "observation-1", kind: "verification", text: "operator@example.com" }] });
  await assert.rejects(peer.ingest(ingestRequest(session, forbidden)), /invalid/i);
  assert.equal((await stat(quarantinePath)).size, sizeAtQuota);
  await peer.ingest(ingestRequest(session));
  const second = bundle({ bundleId: stableId("MMACP1-T01/attempt-2") });
  await assert.rejects(peer.ingest(ingestRequest(session, second)), /record quota/i);
});

test("wrong bundle schema, wrong peer, digest mismatch, and revoked connections never produce receipts", async () => {
  const { dataDir, peer, session } = await peerFixture();
  const wrongSchema = bundle({ schema: "memory-manager.learning-evidence-bundle/v9" });
  await assert.rejects(peer.ingest(ingestRequest(session, wrongSchema)), /invalid/i);
  const wrongPeer = bundle({ producer: "unapproved-producer" });
  await assert.rejects(peer.ingest(ingestRequest(session, wrongPeer)), /producer or project/i);
  await assert.rejects(peer.ingest(ingestRequest(session, { ...bundle(), payloadDigest: "0".repeat(64) })), /digest mismatch/i);
  const revoked = createLearningPeer({ dataDir, connection: connection({ revokedAt: "2026-07-27T01:00:00.000Z" }), resolveSecret: async () => SECRET, now: () => new Date(NOW) });
  await assert.rejects(revoked.ingest(ingestRequest(session)), /revoked/i);
});
