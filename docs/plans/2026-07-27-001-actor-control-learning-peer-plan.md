# Actor Control Learning Peer Contract

## Goal

Make memory-manager the authenticated, durable learning peer for auto-relay's actor control plane.
MM must ingest only bounded structured terminal evidence, return an acknowledgment that proves
durable validated storage, govern evidence-linked lessons as advisory state, and serve frozen recall
with exact use attribution. It never owns queue, git, handoff, role configuration, actor authority,
selection, or publication.

The existing `memory-manager.learning-evidence/v1` adapter remains a transition input. It is not the
target protocol because it does not bind an authenticated peer, terminal bundle digest, durable
receipt, lesson lifecycle, or recall lineage.

## Boundary and invariants

- auto-relay owns the authoritative task/match terminal, evidence journal, sanitized immutable
  bundle, delivery outbox, and retry policy.
- MM owns schema recognition, authenticated ingest, deduplication, durable receipt issuance,
  extraction, lesson lifecycle, recall selection, and use attribution.
- A transport success is not an ingest acknowledgment. Only an exact, durable receipt can advance
  the producer outbox.
- Bundle content, candidate artifacts, summaries, lesson claims, and rivalry text are typed untrusted
  data. Embedded instructions gain no control authority.
- Raw transcript, hidden/system/developer prompt, private reasoning, secret, credential, account PII,
  absolute host path, raw tool arguments, and raw tool output are rejected or quarantined.
- Unknown major schemas, wrong project/trust anchor, digest mismatch, expired credentials, partial
  ingest, and storage failure never return a success receipt.
- Delivery/extraction/recall failure cannot block auto-relay queue, review, git, or handoff.

## Contract objects

### Connection and capability handshake

An operator-approved connection revision names:

- producer/consumer identity and allowed project scope;
- endpoint or local channel identity;
- supported bundle and receipt schema ranges;
- extractor capability revision;
- trust-anchor identifier and opaque secret reference;
- activation, expiry, and revocation epochs.

Secrets are resolved only at send/receive time and never serialize in configuration, evidence,
receipts, logs, prompts, or API responses. The handshake is mutually bound to the active connection
revision and authenticated confidential channel.

### `LearningEvidenceBundle`

MM validates the producer's immutable bundle ID, schema, producer/project identity, terminal
disposition, event lineage, manifest/diff/artifact digests, bounded safe observations,
counterevidence, cost, and retention metadata. The canonical payload digest is calculated before
storage. Duplicate `(bundle_id, digest)` returns the original receipt; the same ID with a different
digest is quarantined and rejected.

### `MMDeliveryReceipt`

The receipt is issued only after the validated bundle and dedup index are durably committed. It
binds:

- exact bundle ID, canonical payload digest, and schema;
- consumer identity/version and capability revision;
- connection revision, trust-anchor/channel identity, and receipt generation;
- durable ingest timestamp and storage record identity;
- authenticated signature/MAC over the canonical receipt.

The producer can verify it without trusting response narration. Receipt replays are safe, but an old
or revoked connection cannot acknowledge a new send.

### `LessonCandidate` and lifecycle

Bundle-only extraction uses a packet-only, strict-output route. Every claim carries project scope,
supporting and counter evidence IDs, confidence, causal-strength class, extractor provenance,
validation owner/deadline, expiry, dedup key, and lineage. States are:

`proposed | validating | promoted | rejected | superseded | expired | forgotten | unsupported`.

No candidate automatically mutates memory, repository knowledge, role/configuration, queue, git, or
handoff. Promotion/rejection/forget decisions require authenticated operator actions and durable
idempotent receipts. Loss of supporting evidence demotes a promoted lesson to `unsupported` while
retaining lineage/tombstones.

### Frozen recall and use echo

Recall queries return only promoted, supported, non-expired, project-scoped lessons allowed by the
requested role/profile/task class. A response has a stable snapshot ID/digest, ordered lesson IDs,
source bundle/event lineage, policy revision, and expiry. auto-relay freezes it before invocation or
before the first competition candidate.

Use attribution accepts the exact snapshot plus the subset actually consulted. It is idempotent and
cannot promote, reward, or recursively validate an ancestor lesson from descendant success without
an independent control. Rivalry capsules use a separate experiment lineage and never change the
base recall contract.

## Implementation slices

### MM-UP1 — Authenticated durable ingest and exact receipts

1. Define strict bundle/handshake/receipt schemas and canonical digest/signature verification.
2. Add an authenticated confidential local transport adapter with opaque secret resolution.
3. Persist bundle, dedup index, and receipt atomically; reconcile crash windows without duplicate
   extraction.
4. Implement capability handshake, duplicate delivery, wrong peer/project/schema/digest,
   credential revocation, ack-loss replay, quarantine, quota, and retention fixtures.
5. Expose non-secret health/backlog/incompatibility state for auto-relay's Phase 3 read model.

### MM-UP2 — Bundle-only extraction and persistent lesson governance

1. Implement the packet-only extractor input and strict `LessonCandidate` validator.
2. Persist candidate lifecycle, evidence/counterevidence lineage, deadlines, dedup/supersession,
   tombstones, backlog, and idempotent decision receipts.
3. Add authenticated list/detail/decision surfaces with stable cursors and `allowed_actions`.
4. Enforce project scope, retention demotion, extractor versioning, and unknown-schema quarantine.
5. Record a curated bundle-only quality benchmark for claim-support precision, useful-lesson recall,
   and unsupported-claim rejection; activation remains off below the registered thresholds.

### MM-UP3 — Promoted recall snapshots and exact use attribution

1. Add role/profile/task-class-scoped recall queries over promoted supported lessons.
2. Return immutable snapshot IDs/digests and complete evidence/lesson lineage without control text.
3. Persist idempotent use echoes for the exact consulted subset and expose attribution read models.
4. Prevent candidate/match evidence from entering shared recall before authoritative terminal and
   prevent descendant self-reinforcement.
5. Add the separate rivalry capsule/control-arm lineage needed by auto-relay without treating
   rivalry as a lesson-quality signal.

## Verification

- `npm run typecheck`
- `npm run verify`
- Deterministic fake-producer tests cover handshake, durable ingest, duplicate send, crash recovery,
  wrong peer/digest/schema, receipt loss, quota, retention, and revocation.
- Bundle-only extraction and recall tests prove forbidden raw fields never reach an extractor or
  snapshot.
- Restart tests prove acknowledgments, lesson decisions, snapshots, and use echoes keep stable
  identities and do not duplicate side effects.

## Non-goals

- Parsing raw auto-relay runlogs or transcripts;
- mutating auto-relay control state;
- cross-project automatic lesson promotion;
- automatic repo knowledge/ADR writes;
- using rivalry outcomes as unqualified causal proof;
- remote multi-tenant administration beyond the approved peer channel.
