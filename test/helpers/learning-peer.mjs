import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LEARNING_BUNDLE_SCHEMA,
  canonicalBundleDigest,
  createLearningPeer,
  signHandshakeRequest,
  signIngestRequest
} from "../../dist/learning-peer.js";

export const SECRET = "test-only-peer-secret-that-is-long-enough";
export const NOW = "2026-07-27T12:00:00.000Z";

export function stableId(label) {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

export function connection(overrides = {}) {
  return {
    revision: "connection-7", producer: "auto-relay", consumer: "memory-manager", project: "memory-manager",
    channel: "local://memory-manager", trustAnchorId: "operator-anchor-1", secretRef: "operator-approved-secret",
    activeAt: "2026-07-27T00:00:00.000Z", expiresAt: "2026-07-28T00:00:00.000Z",
    bundleSchemas: [LEARNING_BUNDLE_SCHEMA], receiptSchemas: ["memory-manager.delivery-receipt/v1"], capabilityRevision: "extractor-1",
    ...overrides
  };
}

export function handshakeRequest(overrides = {}) {
  const request = {
    schema: "memory-manager.peer-handshake/v1", connectionRevision: "connection-7", producer: "auto-relay", consumer: "memory-manager",
    project: "memory-manager", channel: "local://memory-manager", bundleSchemas: [LEARNING_BUNDLE_SCHEMA],
    receiptSchemas: ["memory-manager.delivery-receipt/v1"], nonce: "123e4567-e89b-42d3-a456-426614174000", sentAt: NOW, ...overrides
  };
  return { ...request, mac: signHandshakeRequest(request, SECRET) };
}

export function bundle(overrides = {}) {
  const value = {
    schema: LEARNING_BUNDLE_SCHEMA, bundleId: stableId("MMACP1-T01/attempt-1"), producer: "auto-relay", project: "memory-manager",
    terminal: { disposition: "success", occurredAt: NOW, eventId: "terminal-1" }, eventLineage: [{ id: "terminal-1", digest: "a".repeat(64) }],
    manifestDigest: "b".repeat(64), diffDigest: "c".repeat(64), artifacts: [{ id: "summary", digest: "d".repeat(64) }],
    observations: [{ id: "observation-1", kind: "verification", text: "Validation passed." }], counterevidence: [],
    cost: { inputTokens: 1, outputTokens: 2 }, retention: { expiresAt: "2026-08-27T12:00:00.000Z" }, ...overrides
  };
  return { ...value, payloadDigest: canonicalBundleDigest(value) };
}

export function ingestRequest(session, value = bundle(), requestMac = signIngestRequest(session.sessionId, value, SECRET)) {
  return { session, bundle: value, mac: requestMac };
}

export async function peerFixture(options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "mm-learning-peer-"));
  const peer = createLearningPeer({
    dataDir, connection: connection(), resolveSecret: async (reference) => { assert.equal(reference, "operator-approved-secret"); return SECRET; },
    now: () => new Date(NOW), ...options
  });
  const session = await peer.handshake(handshakeRequest());
  return { dataDir, peer, session };
}

export async function listLessonsEventually(peer, session, expected) {
  let page;
  for (let attempt = 0; attempt <= expected + 1; attempt += 1) {
    page = await peer.listLessons({ session });
    if (page.items.length >= expected) return page.items;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`expected ${expected} lessons, got ${page?.items.length ?? 0}`);
}
