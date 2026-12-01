---
title: Memory Pipeline - Plan
type: feat
date: 2026-06-30
topic: memory-pipeline
artifact_contract: ce-unified-plan/v1
artifact_readiness: requirements-only
product_contract_source: ce-brainstorm
execution: code
---

# Memory Pipeline - Plan

## Goal Capsule

- **Objective:** Replace keyword-based durable memory capture with a checkpointed pipeline that logs all events, extracts candidates with a local LLM, promotes only high-confidence memories, and keeps ambiguous candidates reviewable.
- **Product authority:** The memory system must prefer missing a weak memory over polluting future context with false memories.
- **Open blockers:** Exact local LLM prompt shape, candidate persistence format, and promotion thresholds are deferred to planning.

---

## Product Contract

### Summary

The memory manager should treat raw conversation and agent events as append-only evidence, then derive durable memories through checkpointed extraction and scoring.
Promoted memories become injectable context; uncertain candidates stay pending until later evidence, user correction, or review resolves them.

### Problem Frame

The current hook path proved that keyword heuristics are too eager for durable memory.
Questions, debugging chatter, and tool mentions can look important when read without conversation context, and once promoted they can dirty retrieval results and repo mirrors.

The system still needs automation, but automation should preserve evidence first and promote memory only when reuse value is clear.

### Key Decisions

- **Evidence first:** Raw events are the source of truth; extracted memories are derived records with links back to evidence.
- **Candidate before memory:** LLM extraction produces candidates, not final durable memories.
- **Promotion is conservative:** Automatic promotion requires evidence, future use, confidence, stability, non-ephemeral content, and no conflict with existing memory.
- **Correction is part of the product:** Short negations, typo-tolerant variants, and correction language such as "아니", "아니야", "아니ㅑ", "그게 아니라", "그 뜻이 아니야", "정정", or "수정" must be treated as correction hints, then confirmed against recent context and related memories before update, rejection, or archival.
- **Injection stays selective:** Only relevant promoted memories are injected into future work context.

### Requirements

**Event Capture**

- R1. The system records every conversation and agent event in an append-only event log.
- R2. Raw event logging must not itself create durable memories.
- R3. Event records must be usable as evidence for later candidate extraction and correction.

**Checkpointing and Extraction**

- R4. The system detects memory checkpoints such as topic transitions, task completion, failure review completion, and design decisions.
- R5. At checkpoints, a local LLM extracts memory candidates from bounded event windows.
- R6. Extracted candidates include evidence, future use, stability, confidence, specificity, and whether the content is ephemeral.

**Promotion and Review**

- R7. Candidates default to `pending`.
- R8. A candidate is automatically `promoted` only when evidence exists, future use is clear, stability is at least medium, confidence is high, the candidate is not ephemeral, and no existing memory conflicts.
- R9. Conflicting or ambiguous candidates remain `pending` rather than being injected as durable context.
- R10. Candidates and memories support `promoted`, `pending`, `archived`, and `rejected` states.

**Correction and Decay**

- R11. Correction detection combines phrase hints, typo-tolerant variants, recent context, and local LLM intent classification before searching related pending and promoted memories for modification, rejection, or archival.
- R12. Memories used successfully in later work gain usefulness.
- R13. Memories that are unused, contradicted, or corrected become archive candidates.

**Injection**

- R14. Future task context uses retrieval over promoted memories only.
- R15. Pending memories are visible for review and correction but are not injected unless explicitly requested.

### Key Flows

- F1. Checkpoint extraction
  - **Trigger:** A checkpoint detector identifies task completion, topic transition, failure review completion, or design decision evidence.
  - **Steps:** Read the bounded event window, run local LLM extraction, score candidates, promote only those meeting the promotion gate, and store the rest as pending.
  - **Outcome:** Durable context grows conservatively while raw evidence remains complete.

- F2. User correction
  - **Trigger:** The user uses correction-like language, including short negations or typo-tolerant variants such as "아니", "아니야", "아니ㅑ", "그게 아니라", "그 뜻이 아니야", "정정", or "수정".
  - **Steps:** Classify whether the utterance is memory-correction intent using recent context, search related promoted and pending records only when intent is confirmed, present or apply the most likely correction target, then update state to corrected, rejected, or archived.
  - **Outcome:** Wrong memories can be repaired without hunting through raw logs.

- F3. Context injection
  - **Trigger:** A new task starts.
  - **Steps:** Retrieve relevant promoted memories, rank by relevance and usefulness, inject only the top useful results.
  - **Outcome:** The agent receives compact durable context without pending or noisy candidates.

### Acceptance Examples

- AE1. **Covers R2, R7.** Given a user asks whether `PostToolUse` adds context, when the event is logged, then no promoted memory is created unless a later checkpoint extracts a high-confidence reusable fact.
- AE2. **Covers R8, R9.** Given a candidate has useful content but weak evidence or a conflict, when scoring runs, then the candidate remains pending.
- AE3. **Covers R11.** Given a promoted memory says the user prefers one behavior, when the user later says "아니", "아니ㅑ", or "그 뜻이 아니야" in nearby corrective context, then the system treats the utterance as a correction hint and finds that memory as a correction candidate.
- AE4. **Covers R14, R15.** Given a new task starts, when memory injection runs, then only promoted memories are injected by default.

### Success Criteria

- No keyword-only prompt is promoted as durable memory.
- A checkpoint can produce pending candidates without changing injected context.
- A high-confidence candidate with evidence and future use can be promoted automatically.
- A user correction can find and change a related memory state.
- `npm run verify` covers the core no-noise and promotion-gate behavior.

### Scope Boundaries

- Build the pipeline for local storage and local LLM extraction first.
- Do not build a UI review inbox in the first pass; pending records can be inspectable through CLI or MCP tools.
- Do not send raw conversation events to external services.
- Do not inject pending memories automatically.

### Dependencies / Assumptions

- The local LLM is available for checkpoint extraction.
- Existing `remember`, `recall`, `start_task`, and `finish_task` behavior can be adapted rather than replaced wholesale.
- Repo-local `.memory/agent` remains an explicit Graphify mirror, not primary memory storage.

### Outstanding Questions

- **Resolve before planning:** What exact checkpoint events ship first: `Stop`, `PreCompact`, explicit `finish_task`, or topic-change detection?
- **Resolve before planning:** Which local LLM model is acceptable for extraction latency and quality?
- **Deferred to planning:** What minimal candidate schema supports evidence, score, state, and conflict tracking without overbuilding?
