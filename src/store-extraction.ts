import { appendFile } from "node:fs/promises";
import { userAuthoredText, type MemoryCheckpoint } from "./checkpoints.js";
import { CANDIDATE_CAP, candidatePrompt, canValidateCandidate, correctionContext, correctionPrompt, downwardStates, isBookkeepingOnlyWindow, isCorrectionHintEvent, markContradictedMemories, normalizeCandidates, normalizeCorrectionDecision, promptBudget, relatedMemoryIndexes, RESPONSE_RESERVE, trimEventWindow, windowProject, windowProjectCwd } from "./extraction.js";
import { writeGraphifyExport } from "./integrations.js";
import { embedText, generateJson, OllamaError } from "./ollama.js";
import {
  allowedTransitions
} from "./persistence.js";
import { isDeadlineTimeout } from "./pipeline.js";
import type { StoreContext } from "./store-context.js";
import { embeddingVersionFor } from "./store-retrieval.js";
import { memorySearchText } from "./text.js";
import { type AgentMemory, type MemoryInput } from "./types.js";

// Operations borrow only these capabilities; lock scopes stay inside their original bodies.
type Context = Pick<StoreContext, "candidatePath" | "config" | "exportGraph" | "list" | "logMirrorError" | "logStoreError" | "markContradicted" | "rawEventArchivePath" | "rawEventPath" | "readWithArchive" | "refreshMirrors" | "remember" | "stampCandidateValidated" | "withLock" | "writeMemories">;

// P6(b): correction scanning only inspects UserPromptSubmit events (user-authored), keyed off the
// pipeline event offset. `events[index]` is the event under scan; the classifier context is the
// window up to and including it.
// Mirrors extractFromCheckpoint's contract: `retry` true on a retryable (Ollama-unreachable) failure
// so the caller holds the event for the next drain; `extracted` (R10-D1) true when an LLM generate
// call was actually made (a hint prompt reaching classification) so it charges the drain budget.
// Non-UserPromptSubmit / no-hint events skip before any LLM call — a free advance costing no budget.
// A3-T03: same `failed` signal as extractFromCheckpoint — a poison correction scan advances the event
// offset but produced nothing, so runDrain counts it as a failure rather than clean progress.
// T4: `deadlineAt` bounds the classification generate; a deadline-caused abort returns
// { retry, deadline } so the event stays unscanned and the drain stops with its own reason.
export async function scanCorrection(this: Context, events: Record<string, unknown>[], index: number, deadlineAt?: number): Promise<{ retry: boolean; extracted: boolean; failed?: string; deadline?: boolean }> {
  const event = events[index];
  if (!isCorrectionHintEvent(event)) return { retry: false, extracted: false };
  const prompt = userAuthoredText(event!.payload);

  const context = correctionContext(events, index);
  const model = this.config.extractModel;
  // R9: same fixed-budget trim as extraction so a large context window never silently amputates.
  const extractCtx = this.config.extractCtx;
  const trimmed = trimEventWindow(context, promptBudget(extractCtx), (window, dropped) => correctionPrompt(window, prompt, dropped));
  let extracted = false;
  try {
    extracted = true; // R10-D1: a hinted prompt commits an LLM classification call — charge budget.
    const workspace = windowProjectCwd(
      typeof event?.cwd === "string" ? event.cwd : undefined,
      trimmed.window,
    );
    const decision = normalizeCorrectionDecision(await generateJson(this.config.ollamaHost, model, correctionPrompt(trimmed.window, prompt, trimmed.dropped), { num_ctx: extractCtx, num_predict: RESPONSE_RESERVE, workspace }, deadlineAt !== undefined ? Math.max(1, deadlineAt - Date.now()) : undefined));
    if (!decision.isMemoryCorrection || !decision.targetQuery) return { retry: false, extracted };

    const touched: AgentMemory[] = [];
    // S3: the related-memory read-modify-write runs inside one lock (the generateJson call above
    // deliberately stays outside it so the lock is never held across a slow LLM round-trip).
    await this.withLock(async () => {
      const memories = await this.list();
      const targets = relatedMemoryIndexes(memories, decision.targetQuery);
      if (targets.length === 0) return;

      const now = new Date().toISOString();
      const annotate = (memory: AgentMemory) => {
        memory.updatedAt = now;
        // T5: corrections annotate, never overwrite summary/content (embeddings stay truthful).
        // A3-T08: append rather than overwrite — a second correction must not erase the first
        // annotation (correctionNote is the only durable trace of a non-downward correction).
        if (decision.newSummary) memory.correctionNote = [memory.correctionNote, decision.newSummary].filter(Boolean).join("\n");
        memory.evidence = [memory.evidence, `Correction: ${prompt}`].filter(Boolean).join("\n");
      };

      if (targets.length === 1) {
        // T6: blast radius is the single top-1 scored memory.
        const memory = memories[targets[0]!]!;
        annotate(memory);
        // T4: correction may only move state downward, via the transition rules.
        const target = decision.targetState;
        if (downwardStates.has(target) && (allowedTransitions[memory.state] ?? []).includes(target)) {
          memory.state = target;
          memory.archiveCandidate = true;
          memory.archiveReason = "corrected";
          memory.archiveCandidateAt = now;
        }
        touched.push(memory);
      } else {
        // T6: tied best scores are ambiguous — change no state, flag the set for review.
        for (const index of targets) {
          const memory = memories[index]!;
          annotate(memory);
          memory.archiveCandidate = true;
          memory.archiveReason = "correction-ambiguous";
          memory.archiveCandidateAt = now;
          touched.push(memory);
        }
      }
      await this.writeMemories(memories);
    });
    // Q4: correction moved state/archiveCandidate on the store records — refresh their mirrors too.
    if (touched.length) {
      await this.refreshMirrors(touched);
      await this.exportGraph();
    }
    return { retry: false, extracted };
  } catch (error: any) {
    const message = error?.message ?? String(error);
    await this.logStoreError({ kind: "failure", type: "correction", model, message });
    // T4: a deadline-aborted classification leaves the event unscanned (retry) under its own reason.
    if (isDeadlineTimeout(error, deadlineAt)) return { retry: true, extracted, failed: message, deadline: true };
    return { retry: error instanceof OllamaError && error.retryable, extracted, failed: message };
  }
}

// `retry` is true when extraction failed for a retryable reason (Ollama unreachable) so the caller
// leaves the marker for the next drain; false on success or a non-retryable (poison) failure that
// advances. `extracted` (R10-D1) is true when an LLM generate call was actually made — success or a
// poison failure that still burned the generate timeout — so the caller can charge it against the
// drain budget; empty-window advances leave it false and cost no budget.
// A3-T03: `failed` carries the error message when this checkpoint's extraction hit an error (poison or
// retryable); it is absent on every clean/skipped path. runDrain uses it (with `retry`) to count poison
// failures and surface the last error, so a poison-advanced marker is no longer reported as healthy progress.
// T4: `deadlineAt` bounds the generate call and each candidate embed at the remaining window. The
// checkpoint semantics split on durability: a deadline DURING generate returns { retry, deadline }
// (nothing persisted — the marker stays pending, its evidence window intact); a deadline AFTER the
// candidate JSONL append returns { retry: false, deadline, deferred } (the marker advances; the
// unvalidated candidates stay in the review queue with no duplicate re-extraction).
export async function extractFromCheckpoint(this: Context, checkpoint: MemoryCheckpoint, previousCheckpoint?: MemoryCheckpoint, deadlineAt?: number): Promise<{ retry: boolean; extracted: boolean; failed?: string; deadline?: boolean; deferred?: number }> {
  const model = this.config.extractModel;
  let extracted = false;
  // A3-T04: hoisted so the deferred graphify export in `finally` still fires when a retryable
  // OllamaError aborts the candidate loop after some memories were already remember()'d — matching the
  // prior per-remember export's coverage, just batched to one call.
  let validatedAny = false;
  try {
    // P8: events since the previous checkpoint, filtered to the checkpoint's originating
    // harness + cwd, capped to the most recent 50.
    const until = checkpoint.receivedAt;
    // Guard an inverted boundary: an explicit_finish_task marker carries a wall-clock receivedAt
    // that can read later than a subsequent hook event under clock skew. If the previous boundary
    // is not strictly before this one, drop the lower bound rather than emptying the window.
    const since = previousCheckpoint && previousCheckpoint.receivedAt < until ? previousCheckpoint.receivedAt : undefined;
    // R8-O2: drop MM's own bookkeeping events (McpRecall recall logs, MemoryInjection evidence)
    // before building the window — they are not conversation evidence, so a local LLM extracting
    // "durable memories" would just be reading MM's diary. Filtering here (not after slicing) also
    // stops them from consuming the -50 window slots or rescuing an empty cwd-scoped window (F1).
    // Echo-intersection evidence gathering still reads MemoryInjection elsewhere; only this
    // extraction window is filtered.
    // A3-T05: read live + archive so bounded rotation (rotatePending, below) that ran while this
    // checkpoint was still pending — e.g. an Ollama-down machine whose live log ballooned past the
    // cap — cannot carve events out of this extraction window. The receivedAt (since/until) filter
    // still bounds the set; the archive just restores any window events rotation already moved
    // (same guarantee creditWindowEcho/resolveEvidence give their evidence reads). Dedup by id: a
    // crash between rotation's archive-append and live-shrink leaves rotated events in BOTH files, and
    // unlike resolveEvidence's id-keyed Map this path slices the raw list, so an undeduped duplicate
    // would consume the -50 window slots twice and be fed to the model twice.
    const seenEventIds = new Set<string>();
    const allEvents = (await this.readWithArchive(this.rawEventPath, this.rawEventArchivePath, "hook-events.jsonl")).filter(
      (event) => {
        if (event.event === "McpRecall" || event.event === "MemoryInjection") return false;
        if (typeof event.id !== "string") return true; // legacy id-less events are each distinct — never collapsed
        if (seenEventIds.has(event.id)) return false;
        seenEventIds.add(event.id);
        return true;
      }
    );
    const timeWindow = allEvents.filter((event) => {
      const at = String(event.receivedAt ?? "");
      // A7-T03: same rule as the echo window — a receivedAt-less event can't be time-bounded, so skip it.
      if (!at) return false;
      if (until && at > until) return false;
      if (since && at <= since) return false;
      return true;
    });
    // Scope to the checkpoint's originating harness + cwd (P8's cross-project guarantee).
    let scoped = timeWindow;
    if (checkpoint.harness) scoped = scoped.filter((event) => event.harness === checkpoint.harness);
    if (checkpoint.cwd) scoped = scoped.filter((event) => event.cwd === checkpoint.cwd);
    // F1 (R4 §Acceptance: extraction never attributes a memory to the wrong project): when the
    // checkpoint pins a cwd, project derives from that cwd — so an empty scoped window must NOT
    // fall back to the unscoped time window, or events from another repo sharing this dataDir
    // (a hook-less finish_task(repoDir=B) draining while repo A's hook events are live) would be
    // extracted and tagged project=B. Skip extraction for the marker (advance as poison, log to
    // candidate-errors). The fallback stays only for cwd-less markers, which pin no project.
    if (checkpoint.cwd && scoped.length === 0) {
      await this.logStoreError({ kind: "skip", checkpointId: checkpoint.id, model, message: `scoping-empty: no events matched harness/cwd (${checkpoint.cwd}); skipped extraction to avoid cross-project attribution` });
      return { retry: false, extracted: false };
    }
    let window = (scoped.length > 0 ? scoped : timeWindow).slice(-50);
    if (window.length === 0) return { retry: false, extracted: false };
    if (checkpoint.reason === "hook_stop" && isBookkeepingOnlyWindow(window)) {
      await this.logStoreError({ kind: "skip", checkpointId: checkpoint.id, model, message: "bookkeeping-only: Stop-only window skipped extraction" });
      return { retry: false, extracted: false };
    }
    // R9: trim the window to the fixed context budget so Ollama never silently drops the oldest
    // prompt tokens. Oldest-first, loudly noted; eventIds/windowStart below reflect only the kept
    // events so a candidate never cites evidence the model never saw.
    const extractCtx = this.config.extractCtx;
    const trimmed = trimEventWindow(window, promptBudget(extractCtx), candidatePrompt);
    window = trimmed.window;

    // P9: project derived from the window's cwd, harness from the checkpoint's originating event.
    const workspace = windowProjectCwd(checkpoint.cwd, window);
    const project = windowProject(checkpoint.cwd, window);
    const harness = typeof checkpoint.harness === "string" ? checkpoint.harness : (typeof window.at(-1)?.harness === "string" ? (window.at(-1)!.harness as string) : "unknown-harness");

    extracted = true; // R10-D1: past every empty-window guard, an LLM call is now committed — charge budget.
    const output = await generateJson(this.config.ollamaHost, model, candidatePrompt(window, trimmed.dropped), { num_ctx: extractCtx, num_predict: RESPONSE_RESERVE, workspace }, deadlineAt !== undefined ? Math.max(1, deadlineAt - Date.now()) : undefined);
    const rawCandidateCount = Array.isArray((output as any)?.candidates) ? (output as any).candidates.length : 0;
    const candidates = normalizeCandidates(output, {
      checkpointId: checkpoint.id,
      eventIds: window.map((event, index) => (typeof event.id === "string" ? event.id : `legacy-event-${index}`)),
      windowStart: String(window[0]?.receivedAt ?? ""),
      windowEnd: String(window.at(-1)?.receivedAt ?? ""),
      model,
      project,
      harness
    });
    // A3-T04: normalizeCandidates bounds the list to CANDIDATE_CAP. Log only when the cap is actually
    // saturated (valid candidates hit the ceiling), not merely when the raw list was long — a long raw
    // list of mostly-invalid items truncates to fewer than the cap and drops nothing worth flagging.
    if (candidates.length === CANDIDATE_CAP) {
      await this.logStoreError({ kind: "info", type: "candidate-cap", checkpointId: checkpoint.id, model, message: `candidate list capped at ${CANDIDATE_CAP} (LLM returned ${rawCandidateCount} raw)` });
    }
    // A2-T04: persist the candidates BEFORE the slow validation loop so a mid-loop throw cannot drop
    // the whole window's candidates (durability invariant 5). state/memoryId are stamped afterward via
    // stampCandidateValidated's locked rewrite.
    // ponytail: on a generate-ok-then-retryable-embed-outage retry, the re-drain re-generates fresh
    // (new-uuid) candidate rows, leaving this pass's unstamped rows orphaned in candidates.jsonl —
    // inert bloat (only acceptCandidate reads them, by id). Losing candidates is worse than bloat, so
    // that trade is deliberate; the memory-level re-derivation dedup lands in A2-T05.
    if (candidates.length) {
      await this.withLock(() => appendFile(this.candidatePath, candidates.map((candidate) => JSON.stringify(candidate)).join("\n") + "\n", "utf8"));
    }
    const memories = await this.list();
    const contradictedIds = new Set<string>();
    // T4: from here the candidates are durable, so a deadline no longer holds the marker pending —
    // it stops the (per-candidate embed) validation loop and defers the rest to the review queue.
    let deferred = 0;
    for (let i = 0;i < candidates.length;i++) {
      const candidate = candidates[i]!;
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) { deferred = candidates.length - i; break; }
      // A2-T04: each candidate's validation is isolated — a non-retryable throw on one (bad embed,
      // mirror IO) is logged and skipped so the others still validate. A retryable Ollama outage
      // rethrows to hold the whole window pending for the next drain (no partial advance).
      try {
        // Q5: conflict detection is embedding-based. Build the memory input once and embed the exact
        // text remember() will store (same field shape → same memorySearchText render), so the two
        // sides of the cosine comparison are comparable instead of diverging on empty vs filled lines.
        const memoryInput: MemoryInput = {
          title: candidate.title,
          summary: candidate.summary,
          content: candidate.summary,
          context: `Candidate ${candidate.id} from checkpoint ${checkpoint.id}`,
          kind: candidate.kind,
          action: candidate.futureUse,
          evidence: candidate.evidence.text,
          project: candidate.project,
          harness: candidate.harness,
          tags: ["candidate", "validated"],
          importance: "medium",
          source: "candidate-extraction",
          state: "validated",
          occurredAt: candidate.extractedAt
        };
        const candidateEmbedding = await embedText(this.config.ollamaHost, this.config.embedModel, memorySearchText(memoryInput), deadlineAt !== undefined ? Math.max(1, deadlineAt - Date.now()) : undefined);
        if (canValidateCandidate(candidate, candidateEmbedding, memories, embeddingVersionFor(this.config.embedModel))) {
          // A3-T04: reuse the conflict-gate embedding (same memoryInput → same memorySearchText) instead of
          // re-embedding identical text, and defer the full-store graphify export to one call after the loop.
          const { memory } = await this.remember(memoryInput, { embedding: candidateEmbedding, skipGraphExport: true });
          memories.push(memory);
          validatedAny = true;
          await this.stampCandidateValidated(candidate.id, memory.id); // C1: candidate is now navigable to its memory.
        } else {
          // Collect contradicted ids only; apply them once, outside this snapshot, via markContradicted's
          // locked re-read so a concurrent write is not clobbered by the stale `memories` snapshot.
          for (const marked of markContradictedMemories(candidate, candidateEmbedding, memories, embeddingVersionFor(this.config.embedModel))) {
            contradictedIds.add(marked.id);
          }
        }
      } catch (error: any) {
        if (error instanceof OllamaError && error.retryable) throw error;
        // T4: an embed aborted by the deadline is deferral (this candidate included), not a poison skip.
        if (isDeadlineTimeout(error, deadlineAt)) { deferred = candidates.length - i; break; }
        await this.logStoreError({ kind: "failure", checkpointId: checkpoint.id, candidateId: candidate.id, model, message: error?.message ?? String(error) });
      }
    }
    await this.markContradicted(contradictedIds);
    if (deferred > 0) {
      await this.logStoreError({ kind: "info", type: "deadline-deferred", checkpointId: checkpoint.id, model, message: `drain deadline reached during candidate validation; ${deferred} candidate(s) left unvalidated in the review queue` });
      return { retry: false, extracted, deadline: true, deferred };
    }
    return { retry: false, extracted };
  } catch (error: any) {
    const message = error?.message ?? String(error);
    await this.logStoreError({ kind: "failure", checkpointId: checkpoint.id, model, message });
    // T4: a generate aborted by the deadline persisted nothing — hold the marker pending (retry)
    // under its own stop reason so the evidence window is retried, not lost or poison-advanced.
    if (isDeadlineTimeout(error, deadlineAt)) return { retry: true, extracted, failed: message, deadline: true };
    // A retryable break ignores `extracted` (the marker stays pending); a poison advance that already
    // burned a generate call charges budget so the timeout latency counts against the ceiling.
    return { retry: error instanceof OllamaError && error.retryable, extracted, failed: message };
  } finally {
    // A3-T04: one graphify export for the whole window instead of one per validated candidate (each
    // re-serializes the entire store). In `finally` so a memory persisted before a retryable-abort still
    // gets its graph update. Advisory like remember()'s own export — log and swallow.
    if (validatedAny) {
      try {
        await writeGraphifyExport(this.config, await this.list());
      } catch (error: any) {
        await this.logMirrorError("extraction-graph-export", error);
      }
    }
  }
}
