---
title: Module Boundary Refactor - Plan
type: refactor
date: 2026-07-29
deepened: 2026-07-29
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-plan-bootstrap
execution: code
---

# Module Boundary Refactor - Plan

## Goal Capsule

- **Objective:** Split the repository's oversized source, test, and verification files along durable responsibility boundaries without changing existing public behavior, except for the validated `learning-peer` correctness and wire-contract corrections.
- **Authority:** `AGENTS.md`, accepted ADRs under `docs/decisions/`, and executable compatibility tests override size targets or preferred module shapes.
- **Execution profile:** Correctness before movement, characterization before each extraction, one responsibility cluster per implementation unit, and full repository gates after every gate-triggering unit.
- **Stop conditions:** Stop a unit if it would create a second transaction owner, alter an existing receipt or MCP contract without an explicit version, weaken fsync or ordered-write guarantees, or make verification discovery less exact.
- **Tail ownership:** The implementation run owns regression tests, module moves, documentation updates, and cleanup of abandoned intermediate abstractions.

---

## Product Contract

### Summary

Refactor the seven oversized hotspots into cohesive leaf modules while retaining stable façades for `LearningPeer`, `MemoryStore`, `createDashboard`, MCP bootstrap, and both verification commands.
The target keeps total LOC essentially flat; success is lower change coupling and explicit ownership, not minimizing line count.

### Problem Frame

The current hotspots total 14,869 LOC when the existing `store` support modules and shared verification helper are included.
Several files combine state machines, untrusted-wire validation, persistence, orchestration, presentation, and test harness concerns that change for different reasons.
That concentration raises review cost and merge contention, but a mechanical split would be worse: the repository's safety properties depend on one lock owner, ordered cross-file effects, exact HMAC inputs, shared MCP state, and sequential tests that mutate process globals.

The refactor therefore treats line count as a review trigger.
Responsibility, transaction ownership, compatibility, and failure semantics determine the boundaries.

### Requirements

**Learning-peer correctness and compatibility**

- R1. Unknown extractor schemas must terminally remove the receipt-backed extraction job even when diagnostic quarantine is corrupt or unwritable.
- R2. Recall snapshot v1 must remain complete-or-error; it may not silently return top-K results under the unchanged schema.
- R3. Persisted peer-state versions 2-6 must retain their current migration, replay, attribution, rivalry, retention, digest, and MAC behavior. Every MAC verifier validates shape and length before a constant-time byte comparison, and malformed lengths return authentication failure instead of throwing.
- R4. Attribution admission must enforce independent inclusive count and canonical-byte budgets after pruning while allowing exact idempotent replay at full quota.

**Responsibility and ownership**

- R5. `src/learning-peer.ts` remains the public façade and sole lock, claim, terminal-commit, and quarantine-order owner; extracted wire and state modules are side-effect-free.
- R6. `src/store.ts` remains the `MemoryStore` façade and sole transaction/lock owner; extracted persistence, attribution, and drain helpers return values or effect plans and never acquire locks or perform hidden writes.
- R7. Public import paths, exported symbol identity, durable state upgrades, exact receipt replay, and current CLI entry points remain compatible.
- R8. Dashboard modules preserve the current process-scoped runtime lifecycle, loopback host/origin and JSON/body-size guards, cancellation, child cleanup, text-only rendering of untrusted values, one-click human promotion, and asynchronous full-drain behavior.
- R9. The MCP composition root owns one server/config/store context and passes capability-specific immutable views to registrars; only the root loads config, constructs stateful dependencies, registers the full surface, and connects transport.

**Verification integrity**

- R10. The MCP contract test must freeze the exact set of 21 tools and two resources, normalized input schemas, server instructions, resource metadata, stable outcome tokens, `isError` behavior, and shared durable effects.
- R11. Verification suites must run sequentially in fresh child processes, receive only serialized inputs, use isolated temp roots, restore suite-local resources in `finally`, and fail success runs when the expected suite manifest or executed-step count is incomplete.
- R12. Native tests remain discoverable by the existing top-level `test/*.test.mjs` glob, and shared helpers under `test/helpers/` do not use a `.test.mjs` suffix.

**Maintainability**

- R13. Dependency direction is one-way from entry/facade to domain leaf to pure primitive; no leaf imports an entry module and no cyclic import is introduced.
- R14. Target LOC ranges are planning estimates and hard caps are review triggers; exceeding a cap requires a documented ownership reason rather than a compensating micro-file split.
- R15. No new runtime dependency, storage engine, background daemon, or public administration surface is introduced.

### Acceptance Examples

- AE1. Given a receipt-backed job whose extractor returns an unknown schema and a corrupt quarantine file, when the result is committed, then the job is removed, a visible extraction failure remains, and restart does not reclaim the job.
- AE2. Given more eligible lessons than the former top-K limit, when a caller requests a v1 snapshot, then the peer returns the complete eligible set or rejects the request explicitly and never signs a silently truncated snapshot.
- AE3. Given attribution collections exactly at their byte or count limit, when an identical request is replayed, then the original artifact is returned; when a new artifact would exceed either limit by one unit, then no partial write occurs and the failure identifies the exhausted budget.
- AE4. Given persisted peer-state versions 2-5 or version 6 containing pending/running extraction jobs and v1 recall snapshots, when a fresh peer reads it, then receipts replay, stale claims recover, active claims remain fenced, valid MACs verify, malformed MAC lengths fail authentication without throwing, and invalid structures fail closed.
- AE5. Given one injected `MemoryStore`, when an MCP client runs `start_task → remember → validate_memory → promote_memory → recall/begin_turn → finish_task`, then all capability modules observe the same session, recall log, usefulness credit, and durable files.
- AE6. Given a verification suite that is omitted from the runner or returns without all declared steps, when the command reaches its success path, then it fails instead of printing a false-green summary.

### Scope Boundaries

**In scope**

- Correct the validated `learning-peer` defects before moving their code.
- Split `src/learning-peer.ts`, `src/store.ts`, `src/dashboard.ts`, `src/index.ts`, `test/learning-peer.test.mjs`, `scripts/verify.mjs`, and `scripts/verify-offline.mjs`.
- Strengthen compatibility and verification manifests required to make those moves safe.

**Deferred to Follow-Up Work**

- A versioned bounded-recall schema with authenticated truncation metadata and its producer-side adoption. That protocol requires cross-peer coordination and is not introduced by this structural refactor.
- New MCP tools for dashboard batch review, detailed usage/log views, settings mutation, or learning-peer administration.
- Further decomposition of a target file that remains within its cap and has one coherent transaction or orchestration reason to change.

**Out of scope**

- SQLite or another storage-engine migration, or any new peer-state version.
- Parallel verification execution.
- New UI behavior, visual redesign, external services, or new dependencies.
- Changing dashboard full-drain policy to match deadline-bounded MCP `process_pending`.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Correctness lands before file movement.** The R1, R2 and R4 corrections plus R3 compatibility regressions land in the current module before rename noise obscures review.
- KTD2. **Stable façades retain stateful ownership.** `LearningPeer` retains peer locking and claim/commit sequencing; `MemoryStore` retains store transactions and locks. Leaf modules cannot call filesystem, clock, environment, LLM, mirror, or transport APIs unless their boundary explicitly owns that external effect.
- KTD3. **Store leaves produce immutable next-state or effect plans.** `MemoryStore` is the only executor of atomic write, fsync, rename, quarantine, mirror, `.write.lock`, and `.drain.lock` effects. Leaves classify effects as required or best-effort, and the façade executes them in the current order, including pending generation → primary store → promoted sidecar → committed generation and durable drain output → offset advancement. Ordered writes never become `Promise.all`.
- KTD4. **Wire and state are separate learning-peer leaves with an explicit DAG.** Canonicalization, sign/verify bodies, exact-key validation, and public wire types belong to `learning-peer-wire`; migrations, durable-state validation, pruning, quotas, and lifecycle transforms belong to `learning-peer-state`. The wire module imports neither state nor façade; state may import wire types; the façade imports both. State transforms receive validated values and one sampled time as inputs and never import the façade or filesystem.
- KTD5. **Dashboard runtime and assets separate cleanly without a lifecycle redesign.** Runtime state, abort controllers, timers, model caches and child handles remain process-scoped as they are today. The page shell and browser script are data-only exported strings so `tsc` and the existing `dist/` package contract carry every asset without a copy step. Page may import client text; state, actions and client never import the dashboard entry.
- KTD6. **MCP modules are side-effect-free registrars with least-authority views.** `src/tools/registrar-context.ts` owns the composition root's dependency type and derives immutable capability-specific `Pick` views. Each capability module accepts only the dependencies it uses, imports neither `src/index.ts` nor another registrar, and registers one cohesive tool group. Cosmetic response prose may evolve later, but names, schemas, stable outcome tokens, `isError`, identifiers, and durable effects are compatibility-frozen now.
- KTD7. **Verification keeps one sequential parent runner per lane and verifies built surfaces.** The parent launches each declared suite in a fresh child process, passes serialized inputs, validates structured step events, and alone prints final status and exits. Suites clean up their own resources in `finally`; process exit is the backstop against leaked environment, cwd, module state, timers, fetch stubs, servers or asynchronous work. Except for direct pure-helper tests, compatibility checks import `dist/` output or drive the actual executable/MCP entry point so a missed build export cannot pass.
- KTD8. **LOC is budgeted by responsibility span.** Each estimate starts from the current line span moving into the module, adds 8-12% for imports/exports and isolated fixtures, then removes duplicated setup and comments consolidated at their single owner. A hard cap is a review gate, not a mandate to create tiny files. A cap exception is allowed only for ordered durable-effect code retained by the transaction owner; it cannot justify moving an executor into a leaf.
- KTD9. **Lower coupling is falsifiable.** Before movement, record which symbols and tests change for one representative protocol, state, transaction, dashboard, MCP and verification edit. After each extraction, replay that edit as a no-commit rehearsal: unrelated sibling leaves must remain untouched, and every ownership exception is recorded instead of being hidden by a passing LOC audit.

### Assumptions

- The requested scope is the full set of hotspots identified in the preceding repository audit, not only `learning-peer`.
- Behavior remains unchanged unless R1, R2, R4 or verification integrity requires an explicit correction.
- Existing top-level public module paths are more valuable than a new directory taxonomy, so production leaves use flat names except for the already-natural `src/tools/` and `scripts/verify/` collections.
- Response compatibility is semantic for human prose but exact for schema, stable tokens, identifiers, `isError`, receipt bytes/MACs, and durable effects.

### High-Level Technical Design

```mermaid
flowchart TB
  MCP["src/index.ts composition root"] --> TOOLS["src/tools/* registrars"]
  TOOLS --> STORE["MemoryStore facade and transaction owner"]
  DASH["createDashboard facade"] --> DRUNTIME["process-scoped DashboardRuntime"]
  DRUNTIME --> DSTATE["dashboard state and actions"]
  DRUNTIME --> DPAGE["page shell and client strings"]
  DSTATE --> STORE
  STORE --> SATTR["pure attribution plans"]
  STORE --> SDRAIN["pure drain plans"]
  STORE --> PERSIST["pure persistence codecs and effect plans"]
  PEER["LearningPeer facade and lock owner"] --> WIRE["wire canonicalization and validation"]
  PEER --> PSTATE["state migration and transforms"]
  VERIFY["sequential lane runners"] --> SUITES["isolated domain suites"]
  SUITES --> MCP
  SUITES --> PEER
  SUITES --> STORE
```

```mermaid
sequenceDiagram
  participant Caller
  participant Peer as LearningPeer facade
  participant State as Pure state module
  participant Extractor
  participant Quarantine

  Caller->>Peer: ingest and durable receipt
  Peer->>State: plan pending job
  Peer->>Peer: commit receipt and job under lock
  Peer-->>Caller: signed receipt
  Peer->>Peer: claim job under lock
  Peer->>Extractor: extract outside lock
  Extractor-->>Peer: candidate result or schema failure
  Peer->>State: plan claim-matched terminal state
  Peer->>Peer: commit job removal and result under lock
  Peer->>Quarantine: best-effort diagnostic after terminal commit
```

### Output Structure

```text
src/
  learning-peer.ts
  learning-peer-wire.ts
  learning-peer-state.ts
  store.ts
  store-attribution.ts
  store-drain.ts
  persistence.ts
  pipeline.ts
  dashboard.ts
  dashboard-state.ts
  dashboard-actions.ts
  dashboard-page.ts
  dashboard-client.ts
  tools/
    registrar-context.ts
    context.ts
    lifecycle.ts
    candidates.ts
    maintenance.ts
test/
  helpers/
    learning-peer.mjs
  learning-peer-wire-ingest.test.mjs
  learning-peer-extraction.test.mjs
  learning-peer-lifecycle.test.mjs
  learning-peer-recall.test.mjs
  mcp-contract.test.mjs
  store-effects.test.mjs
scripts/
  verify.mjs
  verify-offline.mjs
  verify-lib.mjs
  verify-fixtures.mjs
  verify-suite-worker.mjs
  verify/
    integration/
      foundation.mjs
      extraction-drain.mjs
      lifecycle-ranking.mjs
      attribution-correction.mjs
      mcp.mjs
      hooks-knowledge.mjs
    offline/
      contracts-config.mjs
      store-durability.mjs
      hooks-context.mjs
      drain-session.mjs
      knowledge-recall.mjs
      operations-eval.mjs
```

### LOC Budget

Current LOC is physical line count on 2026-07-29.
Target is a range because imports, comments, and fixture consolidation are implementation-sensitive; the midpoint supports portfolio sizing and the cap triggers structural review.

| Measured source file | Current LOC |
|---|---:|
| `src/learning-peer.ts` | 1,666 |
| `test/learning-peer.test.mjs` | 1,316 |
| `src/store.ts` | 2,452 |
| `src/persistence.ts` | 83 |
| `src/pipeline.ts` | 199 |
| `src/dashboard.ts` | 1,669 |
| `src/index.ts` | 884 |
| `scripts/verify.mjs` | 3,112 |
| `scripts/verify-offline.mjs` | 3,364 |
| `scripts/verify-lib.mjs` | 124 |

| Current cluster | Current LOC | Target midpoint | Delta |
|---|---:|---:|---:|
| `learning-peer` production | 1,666 | 1,710 | +2.6% |
| `learning-peer` tests | 1,316 | 1,445 | +9.8% |
| `store` + existing `persistence`/`pipeline` | 2,734 | 2,560 | -6.4% |
| dashboard | 1,669 | 1,760 | +5.5% |
| MCP composition and tools | 884 | 1,085 | +22.7% |
| verification scripts and shared helpers | 6,600 | 7,145 | +8.3% |
| **Hotspot portfolio total** | **14,869** | **15,705** | **+5.6%** |

The MCP percentage increase is expected: independent registrars repeat small schema/registration framing, while the composition root becomes inspectable.
The hotspot portfolio remains close to flat and should not exceed roughly 16,000 LOC without a concrete compatibility or fault-injection reason.

#### Learning-peer production and tests

| Target file | Expected LOC | Hard cap | Responsibility |
|---|---:|---:|---|
| `src/learning-peer.ts` | 620-720 | 750 | Public façade, auth, lock, ingest, claim/commit, extraction scheduling, persistence ordering |
| `src/learning-peer-wire.ts` | 520-620 | 650 | Public wire types, schemas, canonical JSON, HMAC bodies, exact untrusted-input validation |
| `src/learning-peer-state.ts` | 420-520 | 550 | Peer-state v2-v6 migration, durable validation, prune, quota, lifecycle and attribution transforms |
| `test/helpers/learning-peer.mjs` | 100-140 | 160 | Shared signed connection, clock, bundle, temp-state builders |
| `test/learning-peer-wire-ingest.test.mjs` | 300-360 | 400 | Golden handshake/ingest, bounds, receipts, migrations, tamper cases |
| `test/learning-peer-extraction.test.mjs` | 380-450 | 500 | Lease, timeout, restart, claim fencing, quarantine terminalization |
| `test/learning-peer-lifecycle.test.mjs` | 250-320 | 360 | Decision receipts, transitions, expiry, unsupported lineage |
| `test/learning-peer-recall.test.mjs` | 260-330 | 370 | v1 completeness, legacy persistence, attribution quotas, retention |

#### MemoryStore

| Target file | Expected LOC | Hard cap | Responsibility |
|---|---:|---:|---|
| `src/store.ts` | 1,000-1,150 | 1,200 | Stable API, path ownership, write/drain locks, transaction and durable-effect ordering |
| `src/persistence.ts` | 180-240 | 260 | Row normalization, serialization, transition rules, operation-budget primitives |
| `src/pipeline.ts` | 220-280 | 300 | Drain/result types, deadline classification, read-only snapshot derivation |
| `src/store-attribution.ts` | 380-470 | 500 | Pure echo/session matching, usage labels, knowledge attribution, immutable effect plans |
| `src/store-drain.ts` | 540-660 | 700 | Pure checkpoint grouping, rotation/compaction plans, extraction outcome and offset plans |

`src/store.ts` deliberately has the largest cap.
Its remaining size is justified only by being the one visible owner of non-reentrant locking and cross-file write order; moving those responsibilities merely to hit a line target is prohibited.

#### Dashboard and MCP composition

| Target file | Expected LOC | Hard cap | Responsibility |
|---|---:|---:|---|
| `src/dashboard.ts` | 180-240 | 260 | Server lifecycle, routing, process-scoped runtime, executable entry and public re-exports |
| `src/dashboard-state.ts` | 260-330 | 360 | Candidate/log/model/usage read model |
| `src/dashboard-actions.ts` | 250-320 | 350 | Guarded settings, candidate review, LLM review, drain actions and cleanup |
| `src/dashboard-page.ts` | 420-500 | 540 | HTML shell and CSS |
| `src/dashboard-client.ts` | 460-560 | 600 | Browser rendering, forms, polling, theme and navigation script |
| `src/index.ts` | 90-130 | 150 | Config/store/server construction, registrar calls, transport connect |
| `src/tools/registrar-context.ts` | 70-100 | 120 | Root dependency type, capability-specific immutable views, error translators and approved adapters |
| `src/tools/context.ts` | 180-230 | 260 | `begin_turn`, `recall`, `search_lessons`, `self_reflect` |
| `src/tools/lifecycle.ts` | 220-280 | 320 | Task, memory creation, validation, promotion and deprecation |
| `src/tools/candidates.ts` | 210-270 | 300 | Candidate review, pending drain and operational statistics |
| `src/tools/maintenance.ts` | 170-220 | 250 | Local embedding, Graphify operations, recent lists and resources |

#### Verification scripts

| Target file | Expected LOC | Hard cap | Responsibility |
|---|---:|---:|---|
| `scripts/verify.mjs` | 100-140 | 160 | Integration suite manifest, serialized inputs, sequential child execution, final exit |
| `scripts/verify-offline.mjs` | 100-140 | 160 | Offline suite manifest, serialized inputs, sequential child execution, final exit |
| `scripts/verify-lib.mjs` | 220-300 | 330 | Assertions, exact step accounting, temp cleanup, child-process event aggregation |
| `scripts/verify-fixtures.mjs` | 160-230 | 250 | Reusable store/config/MCP fixtures without top-level side effects |
| `scripts/verify-suite-worker.mjs` | 100-140 | 160 | Suite loading, serialized input validation, structured step events, local cleanup and exit |
| `scripts/verify/integration/foundation.mjs` | 300-380 | 420 | Build, core store, graph, Ollama envelope and durability integration |
| `scripts/verify/integration/extraction-drain.mjs` | 650-750 | 780 | Extraction windows, budgets, rotation, coalescing and CLI drain |
| `scripts/verify/integration/lifecycle-ranking.mjs` | 430-520 | 560 | Candidate lifecycle, ranking, graph context and trust transitions |
| `scripts/verify/integration/attribution-correction.mjs` | 580-680 | 720 | Correction, echo, usefulness and session attribution |
| `scripts/verify/integration/mcp.mjs` | 420-520 | 560 | Real-client contract, tool/resource parity and cross-capability flow |
| `scripts/verify/integration/hooks-knowledge.mjs` | 370-460 | 500 | Hook subprocesses, knowledge index and mirror integration |
| `scripts/verify/offline/contracts-config.mjs` | 420-520 | 560 | Package, schemas, config, sanitization and provider guards |
| `scripts/verify/offline/store-durability.mjs` | 430-540 | 580 | Atomic writes, locks, fsync, sidecars and row recovery |
| `scripts/verify/offline/hooks-context.mjs` | 340-430 | 470 | Hook deadlines, pointers, checkpoint detection and fail-open behavior |
| `scripts/verify/offline/drain-session.mjs` | 650-750 | 780 | Drain state, rotation, sessions, candidate recovery and usage labels |
| `scripts/verify/offline/knowledge-recall.mjs` | 630-730 | 760 | Knowledge indexing, ranking, union recall and echo classification |
| `scripts/verify/offline/operations-eval.mjs` | 520-640 | 680 | Installer, status, label export, replay and proposal generation |

#### Supporting structural tests

These files are sized explicitly but are not added a second time to the hotspot portfolio total: most assertions move out of the current verification runners, while existing dashboard tests grow in place. The implementation report must reconcile moved versus net-new lines and keep the portfolio below its ceiling.

| Target file | Expected LOC | Hard cap | Responsibility |
|---|---:|---:|---|
| `test/dashboard.test.mjs` | 140-200 | 230 | Route/public-export parity, complete request guards, lifecycle and inert rendering |
| `test/dashboard-actions.test.mjs` | 230-310 | 340 | Action orchestration and visible interaction-state transitions |
| `test/mcp-contract.test.mjs` | 260-340 | 380 | Exact real-client tool/resource/schema/effect parity |
| `test/store-effects.test.mjs` | 320-440 | 480 | Effect-plan purity, ordering, restart and crash recovery |
| `test/verify-harness.test.mjs` | 180-260 | 290 | Manifest, step-count, event-protocol and process-isolation failures |
| `test/helpers/crash-worker.mjs` | 70-110 | 130 | Hard-termination checkpoints for externally acknowledged durable boundaries |

### Implementation LOC Audit (2026-07-29)

Physical line counts after implementation:

| Cluster | Actual LOC | Target midpoint | Result |
|---|---:|---:|---|
| `learning-peer` production + split tests | 3,416 | 3,155 | Every individual file remains within its hard cap |
| `MemoryStore` façade + store leaves | 3,083 | 2,560 | Cap exception: `src/store.ts` is 2,235 lines |
| Dashboard | 1,719 | 1,760 | Within target |
| MCP composition and registrars | 1,008 | 1,085 | Within target; setup and operations are separate cohesive registrars |
| Verification parents, worker, helpers and suites | 7,317 | 7,145 | Three cohesive suites exceed their caps by 20-30 lines |
| **Hotspot portfolio total** | **16,543** | **15,705** | **+5.3% over target; +11.3% over the pre-refactor portfolio** |

The `MemoryStore` exception preserves one executor for non-reentrant locks, atomic replacement, fsync,
mirror/sidecar ordering, extraction, and drain offsets. Moving those effects into a leaf would satisfy
the numeric cap by violating R6/KTD2/KTD3. Its extracted `persistence`, `store-attribution`, and
`store-drain` leaves are pure and total 649 lines; further store decomposition is deferred until an
effect boundary can be moved without creating a second transaction owner.

The verification overage is the cost of the fault-injection work that closes false-green paths:
exact manifests/counts, structured child events, hard-exit and malformed-event cases, and suite-local
fixtures. `attribution-correction` is 750 lines (cap 720), `drain-session` is 807 (cap 780), and
`knowledge-recall` is 780 (cap 760). Each remains one ordered domain suite; splitting only to remove
20-30 physical lines would add another process boundary without reducing responsibility span.

### Phased Delivery

1. **Contract stabilization:** U1 fixes `learning-peer` behavior in place.
2. **Harness integrity:** U4 makes suite omission and cross-suite global leakage fail closed before any test movement.
3. **Learning-peer decomposition:** U2-U3 split characterization tests, wire logic and durable-state transforms.
4. **Core state decomposition:** U5-U6 extract store plans while retaining one transaction owner.
5. **Surface decomposition:** U7-U8 split dashboard and MCP composition behind exact parity tests.
6. **Harness decomposition:** U9-U10 move existing verification steps into isolated domain-suite processes without changing lane semantics.

### System-Wide Impact

- **Developers:** Changes become localized to protocol, state, transaction, UI, tool, or verification domains rather than shared hotspot files.
- **Agent users:** All existing MCP actions and context remain available through one shared durable store; the refactor adds no agent authority.
- **Operators:** CLI commands and dashboard startup stay stable. Integration verification still requires local Ollama; offline verification remains daemon-independent.
- **Persistent data:** No storage migration is introduced. Existing v2-v6 peer state and JSONL files remain readable under the same durability ordering.

### Risks and Mitigations

| Risk | Mitigation |
|---|---|
| A moved helper silently becomes a second lock or write owner | Enforce R5-R6 by direct-import tests and review; leaf APIs return state/effect plans only |
| Cross-file mutual exclusion is mistaken for crash atomicity | Pin each durable effect order with fault injection and preserve recovery behavior at every boundary |
| The unchanged v1 recall schema silently hides truncation | Restore v1 complete-or-error behavior and defer bounded selection until a separately versioned, cross-peer protocol is approved |
| A committed sidecar generation points to missing, partial or stale data | Preserve the pending → primary → complete sidecar → committed protocol and verify the same committed generation before and after lock-free reads |
| Moving drain code implies an exactly-once guarantee it never had | Characterize current retry identities and idempotency owners first; move only paths whose current guarantee is executable, and leave or defer ambiguous paths rather than inventing semantics |
| Split tests depend on old file execution order | Give every test isolated temp state, secret, connection and clock |
| Dashboard extraction accidentally changes its process-scoped lifecycle | Keep one explicit process runtime and characterize current cancellation, model-cache, timer and child cleanup behavior before movement |
| MCP registration omits a tool or resource | Compare exact golden sets and normalized schemas through a real client before and after each move |
| Sequential suites leak globals after failure | Run each suite in a fresh child process, retain suite-local `finally` cleanup for diagnostics, and aggregate only structured events in the parent |
| LOC targets encourage fragmentation | Require one reason-to-change per module and allow the transaction owner to remain larger |
| File counts improve while ordinary changes touch more modules | Record a symbol/change-impact baseline and replay representative edits after each split; unrelated sibling leaves must remain untouched |

---

## Implementation Units

| U-ID | Unit | Primary files | Depends on |
|---|---|---|---|
| U1 | Stabilize learning-peer correctness and v1 compatibility | `src/learning-peer.ts`, `test/learning-peer.test.mjs` | — |
| U4 | Make verification completeness and isolation fail closed | `scripts/verify-lib.mjs`, both runners, suite worker | U1 |
| U2 | Split learning-peer characterization suites | `test/learning-peer-*.test.mjs`, `test/helpers/learning-peer.mjs` | U1, U4 |
| U3 | Extract learning-peer wire and state leaves | `src/learning-peer-*.ts`, `src/learning-peer.ts` | U2 |
| U5 | Extract MemoryStore persistence and attribution plans | `src/store.ts`, `src/persistence.ts`, `src/store-attribution.ts` | U3, U4 |
| U6 | Extract MemoryStore drain plans | `src/store.ts`, `src/store-drain.ts`, `src/pipeline.ts` | U5 |
| U7 | Split dashboard runtime, state, actions and page assets | `src/dashboard*.ts`, dashboard tests | U6 |
| U8 | Split MCP capability registrars behind exact parity | `src/index.ts`, `src/tools/*.ts`, MCP tests | U6 |
| U9 | Split integration verification suites | `scripts/verify.mjs`, `scripts/verify/integration/*.mjs` | U7, U8 |
| U10 | Split offline verification suites | `scripts/verify-offline.mjs`, `scripts/verify/offline/*.mjs` | U9 |

### U1. Stabilize learning-peer correctness and v1 compatibility

- **Goal:** Resolve the R1, R2 and R4 defects and characterize R3 compatibility in the current cohesive file so behavior changes are reviewed independently from module movement.
- **Requirements:** R1-R4; covers AE1-AE4.
- **Dependencies:** None.
- **Files:** `src/learning-peer.ts`, `test/learning-peer.test.mjs`, `test/fixtures/learning-peer-wire-v1.json`, `docs/decisions/M0-ADR-learning-peer-bounded-async-state.md`.
- **Approach:**
  1. Characterize current v1 receipt/state replay and add the missing failure regressions.
  2. Make terminal peer state authoritative before best-effort quarantine.
  3. Restore v1 complete-or-error behavior and remove silent top-K slicing; do not introduce a new recall or peer-state schema in this unit.
  4. Compute attribution canonical bytes after pruning, inside the lock, on the exact proposed collection state; keep replay checks before admission checks.
  5. Update the ADR to make versioned bounded selection a producer-coordinated follow-up rather than an implicit v1 behavior.
- **Patterns to follow:** Exact receipt replay and fail-closed upgrade validation in `src/learning-peer.ts`; commit boundaries in `docs/decisions/MMACP1-T01-ADR-ingest-commit-boundary.md` and `docs/decisions/M0-ADR-learning-peer-bounded-async-state.md`.
- **Test scenarios:**
  - Covers AE1. Corrupt and unwritable quarantine diagnostics cannot prevent job removal or visible failure persistence.
  - Covers AE1. A state-write failure does not falsely terminalize or acknowledge an uncommitted result.
  - Covers AE2. Default v1 returns the full eligible set or an explicit bounded failure and never slices silently.
  - Covers AE3. Exact replay succeeds at full count/byte quota; a new write at limit plus one leaves state byte-identical.
  - Covers AE3. Valid pre-existing over-limit state remains replayable while rejecting a genuinely new artifact without changing durable bytes.
  - One lock-scoped time sample handles exact retention-cutoff equality and compacts snapshot, echo and rivalry records as one lineage group.
  - Covers AE4. A restart accepts valid legacy state and rejects tampered schema, digest, MAC, or malformed MAC length without modifying durable bytes.
- **Verification:** The focused learning-peer suite proves the new contract, then all repository gates remain green.

### U4. Make verification completeness and isolation fail closed

- **Goal:** Remove false-green omission and cross-suite process-state leakage before large-scale movement.
- **Requirements:** R11-R12; covers AE6.
- **Dependencies:** U1.
- **Files:** `scripts/verify-lib.mjs`, `scripts/verify-fixtures.mjs`, `scripts/verify-suite-worker.mjs`, `scripts/verify.mjs`, `scripts/verify-offline.mjs`, `test/verify-harness.test.mjs`.
- **Approach:**
  1. Turn expected step accounting into a success-path assertion rather than informational output.
  2. Add an exact suite/test manifest check instead of relying on a low test-count floor.
  3. Define a structured child-to-parent event protocol for declared steps, results and diagnostics.
  4. Launch suites sequentially in fresh child processes with serialized temp-root/config inputs; centralize reusable fixtures that have no top-level side effects.
  5. Keep partial check output for failure diagnostics while preventing success exit on missing work, malformed events, early child exit or leaked steps.
- **Patterns to follow:** `createVerifyHelpers` lifecycle and sanitized environment handling in `scripts/verify-lib.mjs`.
- **Test scenarios:**
  - Covers AE6. A runner declaring one more step than executed fails.
  - Covers AE6. An omitted, duplicated or renamed suite/test path fails manifest validation.
  - A failed or abruptly exited child still prints completed checks and preserves its temp directory for inspection.
  - Environment, cwd, module cache, fetch stubs, timers or asynchronous work leaked by one fixture cannot affect the next suite process.
  - `expectedChecks` counts `step`/`stepAsync`, not assertions inside a step.
- **Verification:** Both existing commands still run suites sequentially, and focused harness tests prove omission, event-protocol and process-isolation failures fail closed.

### U2. Split learning-peer characterization suites

- **Goal:** Partition the 1,316-line suite by lifecycle without changing coverage or creating order dependence.
- **Requirements:** R7, R12, R14.
- **Dependencies:** U1, U4.
- **Files:** `test/learning-peer.test.mjs`, `test/helpers/learning-peer.mjs`, `test/learning-peer-wire-ingest.test.mjs`, `test/learning-peer-extraction.test.mjs`, `test/learning-peer-lifecycle.test.mjs`, `test/learning-peer-recall.test.mjs`, `scripts/verify-offline.mjs`.
- **Approach:**
  1. Move common signed fixtures into a non-test helper.
  2. Move tests by the four target behavior groups without rewriting assertions.
  3. Give each test isolated temp state, clock and identity inputs.
  4. Replace the obsolete monolith only after the top-level glob discovers every new suite and the U4 discovery manifest matches disk exactly.
- **Execution note:** Treat this as characterization movement; no production change belongs in this unit.
- **Patterns to follow:** Top-level test discovery in `package.json`; the Node directory-argument caveat in `docs/knowledge/node-test-dir-arg-fails-use-glob.md`.
- **Test scenarios:**
  - Every split file runs alone and in the full glob with the same pass count.
  - Reordering the split files does not alter generated IDs, clock outcomes or durable state.
  - A deliberately renamed or omitted suite makes the discovery contract fail.
- **Verification:** All original named tests are represented once, all new suites run independently, and the removed monolith leaves no duplicate execution.

### U3. Extract learning-peer wire and state leaves

- **Goal:** Reduce `src/learning-peer.ts` to the stateful façade while preserving every public symbol and state transition.
- **Requirements:** R3, R5, R7, R13-R14; covers AE4.
- **Dependencies:** U2.
- **Files:** `src/learning-peer.ts`, `src/learning-peer-wire.ts`, `src/learning-peer-state.ts`, the U2 test files.
- **Approach:**
  1. Move public wire types, schema constants, canonical bodies, sign/verify helpers and exact validators to the wire leaf.
  2. Move durable state shapes, peer-state v2-v6 migration/validation, pruning, quota and lifecycle transforms to the state leaf.
  3. Re-export all prior public symbols from `src/learning-peer.ts` and retain `LearningPeerError` identity.
  4. Preserve digest shape/length validation followed by constant-time byte comparison in every handshake, session, receipt, decision, recall and lineage verifier.
  5. Keep input snapshot, repeated in-lock auth/time checks, claim fencing, write ordering and extraction invocation in the façade.
- **Patterns to follow:** Existing pure seams in `src/extraction.ts`, `src/persistence.ts` and `src/pipeline.ts`.
- **Test scenarios:**
  - Every previously exported symbol imports from `src/learning-peer.ts` with unchanged runtime/type identity.
  - Pure leaf imports perform no filesystem, timer, extractor or lock action.
  - Covers AE4. All legacy and v6 lifecycle fixtures produce the same validated state or fail at the same boundary.
  - Receipt and snapshot identity/MAC fixture bytes remain stable for unchanged v1 inputs.
  - Malformed, short and long MAC values fail authentication without throwing; valid comparisons retain constant-time comparison after the move.
- **Verification:** Source files meet their LOC caps, dependencies are acyclic, and the U2 suites plus repository gates pass.

### U5. Extract MemoryStore persistence and attribution plans

- **Goal:** Move pure record and attribution logic out of `MemoryStore` while keeping transaction and durable effects visible in the façade.
- **Requirements:** R6-R7, R13-R14; supports AE3 and AE5.
- **Dependencies:** U3, U4.
- **Files:** `src/store.ts`, `src/persistence.ts`, `src/store-attribution.ts`, `test/store-effects.test.mjs`, `test/helpers/crash-worker.mjs`, `test/r18-t11-pipeline-snapshot.test.mjs`, `test/r20-t01-candidate-error-kinds.test.mjs`.
- **Approach:**
  1. Record the pre-split symbol/change-impact baseline, then characterize non-reentrant read/quarantine paths, sidecar generation and attribution write order.
  2. Extend persistence with pure row codecs and transition/serialization rules.
  3. Extract echo-window matching, injection resolution, usage-label construction and knowledge attribution as immutable plans.
  4. Let `MemoryStore` execute all reads, locks, writes, mirror calls and one lock-scoped clock sample in their current order.
  5. Preserve durable pending generation → primary JSONL → complete promoted sidecar → committed same-generation order; lock-free readers verify the same committed generation before and after reading the sidecar.
- **Patterns to follow:** `normalizeStoredMemory` in `src/persistence.ts`; file-scoped error-kind derivation in `docs/knowledge/candidate-errors-kind-split-is-file-scoped.md`.
- **Test scenarios:**
  - Pure planners are deterministic and do not touch filesystem, environment or clock.
  - A read-triggered quarantine path does not reacquire the non-reentrant write lock.
  - Exception injection after every marker/file write, file sync, rename and directory sync reopens as either the complete new generation or source-of-truth fallback, never a partial or stale promoted sidecar.
  - A disposable worker hard-terminates at each externally visible generation boundary; a separately started process recovers without producer cleanup.
  - Covers AE3. Attribution plans preserve idempotency, count/byte admission and lineage-group compaction.
  - Exact retention-cutoff equality and interrupted compaction retain or remove snapshot, echo and rivalry records as one group with no orphan.
- **Verification:** `MemoryStore` remains the only write-lock owner; a representative attribution-only edit touches its planner and façade call site but not the drain leaf; store-focused native tests and both repository gates pass.

### U6. Extract MemoryStore drain plans

- **Goal:** Separate checkpoint/drain decision logic from the façade without moving drain or write lock ownership.
- **Requirements:** R6-R7, R11, R13-R14.
- **Dependencies:** U5.
- **Files:** `src/store.ts`, `src/store-drain.ts`, `src/pipeline.ts`, `test/store-effects.test.mjs`, `test/helpers/crash-worker.mjs`, `test/r18-t11-pipeline-snapshot.test.mjs`.
- **Approach:**
  1. Record the pre-split symbol/change-impact baseline and characterize durable output-before-offset order, archive rotation, compaction, existing retry identities and deadline outcomes.
  2. Extract pure stream grouping, coalescing, rotation/compaction and next-offset plans.
  3. Keep LLM calls outside the write lock and retain `.drain.lock` orchestration in `MemoryStore`.
  4. Preserve file-specific `StoreErrorKind` routing and stop-reason reporting.
  5. Preserve documented retry identities and idempotency owners. If a replayable effect has no established contract, keep that path in the façade and record a follow-up instead of inventing exactly-once semantics during extraction.
- **Patterns to follow:** Existing result types and read-only derivation in `src/pipeline.ts`; extraction/correction pure logic in `src/extraction.ts`.
- **Test scenarios:**
  - Established idempotent paths retain their current no-loss/no-duplicate behavior when durable output exists but offset advancement has not completed.
  - An offset write never precedes the output it acknowledges.
  - Exception injection covers internal output and offset transitions; a disposable worker hard-terminates after durable output and at externally acknowledged offset boundaries, then a separate process verifies the current recovery contract.
  - Coalesced windows, deadline partial progress and poison failures retain current summaries.
  - Compaction removes no live or archived bytes before every relevant consumer offset passes them; interruption leaves a readable old or new representation.
  - No extracted helper acquires `.write.lock` or `.drain.lock`.
- **Verification:** Fault-injection and hard-termination tests preserve the established contract; a drain-only edit touches its planner and façade call site but not attribution; `src/store.ts` stays under cap and both gates pass.

### U7. Split dashboard runtime, state, actions and page assets

- **Goal:** Isolate server lifecycle, read model, mutations, page shell and browser behavior behind `createDashboard`.
- **Requirements:** R8, R13-R14.
- **Dependencies:** U6.
- **Files:** `src/dashboard.ts`, `src/dashboard-state.ts`, `src/dashboard-actions.ts`, `src/dashboard-page.ts`, `src/dashboard-client.ts`, `test/dashboard.test.mjs`, `test/dashboard-actions.test.mjs`.
- **Approach:**
  1. Make the existing process-scoped runtime explicit; keep drain/review state, model caches, child handles and cleanup at that lifecycle without introducing per-server isolation.
  2. Move read-only aggregation and guarded actions into separate modules.
  3. Move HTML/CSS and client JS into compiled string modules without runtime filesystem reads.
  4. Re-export `DashboardState`, `collectState` and `createDashboard` from `src/dashboard.ts`.
  5. Apply loopback `Host`, loopback `Origin`, JSON content-type and bounded-body checks before parsing or mutation on every POST route.
  6. Render every store- or provider-derived string through text-only DOM sinks; the extracted client may not introduce HTML insertion for those values.
  7. Preserve the intentional dashboard/MCP orchestration differences.
- **Patterns to follow:** Existing `collectState` and `createDashboard` public seams; current tests' loopback server setup.
- **Test scenarios:**
  - Repeated dashboard construction observes the same current process-scoped review, drain, cancellation and model-cache semantics.
  - Current close/abort paths retain their child-process and timer cleanup behavior.
  - Invalid host, origin, content type and oversized bodies are rejected before parsing or mutation on every POST route.
  - Stored titles, lessons, logs and provider text containing HTML/script-like strings remain inert visible text.
  - One-click promotion still composes accept → validate → promote, while MCP `accept_candidate` remains validated-only.
  - Full dashboard drain remains asynchronous and MCP drain remains deadline-bounded.

| Interaction | States to preserve | Regression signal |
|---|---|---|
| Initial refresh/candidates | loading, empty, populated, fetch error | Same disabled controls, empty/error text and retry path |
| Candidate action | pending, success, validation/promotion error | No repeat click while pending; same status/toast and refresh behavior |
| Full drain | running, completed, partial/error | Same asynchronous progress, disabled controls and retry affordance |
| LLM review | starting, running, stopping, completed, error | Same cancellation control, child cleanup and terminal status |
| Settings | loading, loaded, save pending, save failure | Same form enablement, error text and retry behavior |

- **Verification:** Existing route/action tests, interaction-state characterization and guard/inert-rendering cases pass; the rendered page contains the same client entry behavior and public exports remain available.

### U8. Split MCP capability registrars behind exact parity

- **Goal:** Make `src/index.ts` a small composition root without changing agent-visible capabilities or shared state.
- **Requirements:** R9-R10, R13-R14; covers AE5.
- **Dependencies:** U6.
- **Files:** `src/index.ts`, `src/tools/registrar-context.ts`, `src/tools/context.ts`, `src/tools/lifecycle.ts`, `src/tools/candidates.ts`, `src/tools/maintenance.ts`, `test/mcp-contract.test.mjs`, `scripts/verify.mjs`.
- **Approach:**
  1. Capture a pre-move golden contract through a real MCP client.
  2. Introduce `src/tools/registrar-context.ts` with one composition-owned root type and immutable capability-specific views containing only the store/config/adapters each registrar uses.
  3. Move one capability group at a time; type each registrar against its narrow view and prohibit top-level config loads, store construction or transport connection in leaves.
  4. Keep error translators and deliberate response distinctions at their current owners.
- **Patterns to follow:** Current module-level single store in `src/index.ts`; shared schema primitives in `src/schemas.ts`.
- **Test scenarios:**
  - Exact 21-tool and two-resource sets, titles, schemas, instructions, URIs and MIME types match the golden.
  - Covers AE5. The full cross-capability flow observes one store and unchanged durable effects.
  - Invalid input, not-found, embedding-unavailable and partial-drain cases retain `isError` and stable guidance tokens.
  - Importing any registrar performs no I/O and does not connect transport.
  - Type checking rejects a registrar that reaches beyond its declared capability view.
- **Verification:** MCP golden/parity tests and both repository gates pass; a tool-group-only edit does not touch sibling registrars, and `src/index.ts` meets its cap.

### U9. Split integration verification suites

- **Goal:** Replace the 3,112-line integration runner body with sequential isolated domain-suite processes while preserving its Ollama and result semantics.
- **Requirements:** R11, R13-R14; covers AE6.
- **Dependencies:** U7, U8.
- **Files:** `scripts/verify.mjs`, `scripts/verify-lib.mjs`, `scripts/verify-fixtures.mjs`, `scripts/verify/integration/*.mjs`, `test/verify-harness.test.mjs`.
- **Approach:**
  1. Define the exact ordered suite manifest and a serialized suite-input contract.
  2. Move existing named steps without changing their assertions or lane.
  3. Let the parent launch one suite worker at a time; each suite receives an isolated temp root, owns its servers/MCP clients/children, and emits structured step events.
  4. Retain suite-local `finally` cleanup for diagnostics even though process exit supplies isolation.
  5. Keep mock-server subprocess calls asynchronous so each suite worker's event loop can serve them.
- **Patterns to follow:** Sequential `step`/`stepAsync` behavior in `scripts/verify-lib.mjs`; integration lane ownership of mock HTTP and real MCP subprocesses.
- **Test scenarios:**
  - Every original integration step executes exactly once in the declared order.
  - Covers AE6. Missing suite or step fails the success path.
  - A suite failure or hard exit cannot leak globals, timers, module state or writes into the next suite and never touches the real user store.
  - Suite-local stub servers remain responsive while their child processes execute.
- **Verification:** `npm run verify` reports the same named checks and outcomes, and all target files remain within caps.

### U10. Split offline verification suites

- **Goal:** Replace the 3,364-line offline runner body with deterministic domain suites while keeping the no-Ollama contract.
- **Requirements:** R11-R15; covers AE6.
- **Dependencies:** U9.
- **Files:** `scripts/verify-offline.mjs`, `scripts/verify-lib.mjs`, `scripts/verify-fixtures.mjs`, `scripts/verify/offline/*.mjs`, `test/verify-harness.test.mjs`.
- **Approach:**
  1. Define the exact ordered offline suite manifest.
  2. Move named steps according to runtime dependency, not merely the source file they mention.
  3. Run each suite through the same fresh-process worker and serialized event protocol as the integration lane.
  4. Assert that no suite starts a mock HTTP server or reaches a live Ollama endpoint.
  5. Preserve package, install, status, eval and native-test discovery coverage.
- **Patterns to follow:** The explicit offline lane contract at the top of `scripts/verify-offline.mjs`; test-glob guidance in `docs/knowledge/node-test-dir-arg-fails-use-glob.md`.
- **Test scenarios:**
  - Every original offline step executes exactly once and the exact manifest matches disk.
  - Covers AE6. Partial native-test discovery, renamed suites and count mismatch fail.
  - Each suite runs in a fresh process with sanitized env and cannot route writes to the real user store or leak state to its successor.
  - The offline lane succeeds with Ollama unavailable and fails if a test accidentally requires it.
- **Verification:** `npm run verify:offline`, `npm test`, `npm run typecheck`, and the final integration gate all pass.

---

## Verification Contract

| Gate | Applies to | Proves |
|---|---|---|
| Focused top-level `node:test` files | Every behavior-bearing unit | Characterization, failure paths, import side effects and exact contracts |
| `npm test` | Every unit adding or moving native tests | The existing top-level glob discovers the exact expected test manifest |
| `npm run typecheck` | Every source or script-facing type change | Strict TypeScript and public re-export compatibility |
| `npm run verify:offline` | Every code unit | Deterministic store/config/hook/package/eval behavior without Ollama |
| `npm run verify` | Every code unit before completion | Real MCP, mock HTTP, local Ollama and end-to-end integration behavior |
| Durable fault/restart matrix | U1, U5, U6 | Exception injection covers internal write/sync/rename transitions; hard-terminated workers and separate recovery processes cover externally acknowledged job, generation and offset boundaries under the established contract |
| Diff and import review | Every structural unit | One owner per rule, no cycles, no hidden side effects, no abandoned wrappers |
| Change-impact rehearsal | Before movement and after U3, U5-U10 | A representative responsibility-specific edit touches its owner and necessary façade/composition call site but leaves unrelated sibling leaves unchanged |
| LOC audit | U3, U6-U10 | Each target stays within its hard cap or records a concrete ownership exception |

The final run must observe exact suite manifests and exact executed-step counts.
A message such as “checks not run” on an otherwise successful exit is a failure, not a warning.
Rejected operations compare before/after file bytes; canonical rewrites reopen a fresh owner and compare semantic on-disk state.

---

## Definition of Done

- R1-R15 are implemented and AE1-AE6 are covered by executable tests.
- `LearningPeer` and `MemoryStore` remain the sole stateful owners described by KTD2.
- v1 receipts and recall snapshots preserve complete-or-error compatibility; no new recall or peer-state schema is introduced.
- Every extracted MAC verifier rejects malformed shape/length without throwing and retains constant-time byte comparison for valid-length digests.
- A committed sidecar generation never validates a missing, partial, stale or differently generated sidecar.
- Drain extraction preserves each currently documented retry/idempotency guarantee and leaves contract-ambiguous paths at the façade or in explicit follow-up scope.
- Rejected attribution admission leaves state byte-identical, and retention leaves no orphan echo or rivalry record.
- Every pre-refactor public export, CLI command, MCP tool/resource and dashboard entry point remains available.
- MCP contract parity proves exactly 21 tools, two resources and one shared durable store.
- Dashboard POST guards, inert text rendering and current interaction states are executable compatibility checks.
- Both verification lanes use exact manifests, sequential fresh-process suites, structured step accounting and failure-safe resource cleanup.
- Target files meet hard caps, or a single documented ownership exception explains why further splitting would weaken a transaction or orchestration boundary.
- `npm test`, `npm run typecheck`, `npm run verify:offline`, and `npm run verify` pass.
- The durable fault/restart matrix uses separate processes at externally acknowledged boundaries and demonstrates no false acknowledgement, stale recall, orphan lineage, or regression from established output/offset semantics.
- Representative change rehearsals show lower coupling: unrelated sibling modules stay untouched and any exception names the ownership reason.
- No new runtime dependency, storage migration, duplicated lock owner, circular import, dead compatibility shim, or abandoned experimental code remains.
