// verify:offline — the fast gate (B9). Build + deterministic store/config/text/graph checks with
// NO Ollama dependency (no live daemon, no mock http server). `verify` stays the integration gate;
// this is the subset a pure store/config/text/graph change can run first. Every op used here
// (loadConfig, pure text/math/graph fns, store.appendRawEvent(success)/list/transitionMemory)
// avoids embedText/generateJson, so no Ollama is reached.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, makeStore, memoryTemplate, root, sanitizedEnv } from "../../verify-lib.mjs";

export const expectedSteps = [
  "A2-T04: contradiction marking re-reads under lock so a concurrent write survives",
  "A2-T04: candidates persist before validation; a mid-loop throw keeps the others",
  "A2-T04: remember() swallows a mirror-write failure and logs it, not fails the caller",
  "A2-T05: re-deriving an identical candidate is deduped, not duplicated",
  "A2-T05: a superseded memory does not block a new candidate's validation",
  "drain rotates the oldest events past the cap and keeps them resolvable (C4)",
  "rotation is deferred while a checkpoint is still pending extraction (C4)",
  "bounded deferral: a pending checkpoint stops blocking rotation once the live log passes 4× cap (A3-T05)",
  "drain budget: LLM-free advances never consume budget and report zero extractions (R10-D1)",
  "drain coalescing: a same-stream run extracts only its newest marker; a retryable outage holds the whole run (R10-D2)",
  "drain coalescing: strong-echo credit still runs for every checkpoint in a coalesced run (R10-D2)",
  "drain lock: a fresh held lock makes the drain skip instantly; releasing it lets the same backlog drain (R10-D3)",
  "drain lock: a stale (dead/timed-out) holder is stolen so a crashed drainer can't wedge the pipeline (R10-D3)",
  "drainAll drains bookkeeping-only checkpoints to completion in one call (R16-S3)",
  "drainAll on an empty queue is a no-op that stops 'empty' (R16-S3)",
  "drain CLI env-less entry drains to completion and exits 0 (R16-S1)",
  "drain CLI on an empty queue exits 0 with a zero-summary (R16-S1)",
  "A2-T06: overshooting drain offsets are clamped to file length so the tail is not skipped",
  "A2-T06: drain never throws even when its own error logging fails",
  "A2-T06: a corrupt pipeline-state reset re-extracts but does not re-credit usefulness",
  "A4-T02: a keyless Stop credits live injection evidence without reading the archive",
  "A4-T02: a keyed Stop still falls back to the archive when its injection was rotated out",
  "A4-T02: a multi-nonce keyed Stop falls back when only some nonces are in live",
  "A4-T02: pruneArchives bounds the archive to the newest retention window",
  "A4-T03: drain strips embeddings from terminal (deprecated/superseded) memories but keeps recallable ones intact",
  "A4-T03: drain archives terminal candidates past the cap, keeps pending ones live (accept_candidate still finds them)",
  "A4-T03: drain caps candidate-errors.jsonl to the newest cap lines",
  "begin_turn recalls register into an open session so finish_task credits them (F3)",
  "registerRecalls prefers the exact-task session so credit lands where finish_task looks (F3)",
  "finish_task on an already-finished session reports honestly, records nothing (A3-T10)",
  "finish_task and registerRecalls refuse to guess among multiple active sessions (A3-T10)",
  "start_task without project recalls unfiltered but records the default on the session (A3-T10)",
  "session/candidate reads normalize malformed rows instead of crashing (A3-T10)",
  "memory reads normalize partial rows and quarantine unrecoverable ones with a reason (P6/T6)",
  "promoted sidecar failure logs lock-free without stalling the committed mutation (P7/T6)"
];

export async function runSuite({ helpers, input }) {
  const { assert, assertRejects, mkdtempSync, step, stepAsync } = helpers;

  await stepAsync("A2-T04: contradiction marking re-reads under lock so a concurrent write survives", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a2t04-contradict-"));
    const store = await makeStore(dataDir, { drainBudget: 5 });
    // Seed a promoted memory the extracted candidate will contradict (same embedding, different summary).
    const promoted = memoryTemplate({ id: "mem-promoted", state: "promoted", summary: "old belief", embedding: [1, 0], embeddingDim: 2 });
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(promoted) + "\n", "utf8");
    // One conversation event + a Stop → a hook_stop checkpoint the drain extracts.
    await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-07-04T00:00:00.000Z", cwd: "/repos/x", harness: "codex", payload: { prompt: "we decided the opposite" } });
    await store.appendRawEvent({ event: "Stop", receivedAt: "2026-07-04T00:01:00.000Z", cwd: "/repos/x", harness: "codex", payload: { summary: "checkpoint" } });

    const realFetch = global.fetch;
    let concurrentInjected = false;
    try {
      global.fetch = async (url, init) => {
        const u = String(url);
        if (u.includes("/api/generate")) {
          return { ok: true, status: 200, json: async () => ({ response: JSON.stringify({ candidates: [{ title: "New belief", summary: "the opposite is true", futureUse: "apply the opposite", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "user said so", kind: "insight" }] }) }) };
        }
        if (u.includes("/api/embed")) {
          // Simulate a concurrent writer landing between the loop's snapshot and markContradicted's
          // locked re-read: append a brand-new memory the snapshot never saw.
          if (!concurrentInjected) {
            concurrentInjected = true;
            const concurrent = memoryTemplate({ id: "mem-concurrent", state: "promoted", summary: "unrelated fresh memory", embedding: [0, 1], embeddingDim: 2 });
            appendFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(concurrent) + "\n", "utf8");
          }
          return { ok: true, status: 200, json: async () => ({ embeddings: [[1, 0]] }) };
        }
        throw new Error(`unexpected fetch: ${u}`);
      };
      await store.drainPending();
    } finally {
      global.fetch = realFetch;
    }
    const memories = await store.list();
    const marked = memories.find((m) => m.id === "mem-promoted");
    assert(marked && marked.archiveCandidate === true && marked.archiveReason === "contradicted", `The contradicted memory must be archived. Got: ${JSON.stringify(marked)}`);
    assert(memories.some((m) => m.id === "mem-concurrent"), "A memory written concurrently (after the loop's snapshot) must survive the contradiction rewrite — the locked re-read must not clobber it with a stale snapshot.");
  });

  await stepAsync("A2-T04: candidates persist before validation; a mid-loop throw keeps the others", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a2t04-persist-"));
    const store = await makeStore(dataDir, { drainBudget: 5 });
    await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-07-04T00:00:00.000Z", cwd: "/repos/x", harness: "codex", payload: { prompt: "three lessons" } });
    await store.appendRawEvent({ event: "Stop", receivedAt: "2026-07-04T00:01:00.000Z", cwd: "/repos/x", harness: "codex", payload: { summary: "checkpoint" } });

    const mk = (n) => ({ title: `cand ${n}`, summary: `lesson number ${n}`, futureUse: `apply ${n}`, stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: `evidence ${n}`, kind: "insight" });
    const realFetch = global.fetch;
    try {
      global.fetch = async (url, init) => {
        const u = String(url);
        if (u.includes("/api/generate")) {
          return { ok: true, status: 200, json: async () => ({ response: JSON.stringify({ candidates: [mk(1), mk(2), mk(3)] }) }) };
        }
        // Candidate #2's embedding request returns no vector (a non-retryable OllamaError); #1 and #3
        // embed fine. A non-retryable per-candidate throw must be isolated, not abort the window.
        // #1 and #3 get orthogonal vectors so they do not contradict each other (cosine 0 < 0.85).
        const body = JSON.parse(init.body);
        const input = String(body.input ?? body.prompt ?? "");
        if (input.includes("number 2")) return { ok: true, status: 200, json: async () => ({}) };
        const vector = input.includes("number 3") ? [0, 1] : [1, 0];
        return { ok: true, status: 200, json: async () => ({ embeddings: [vector] }) };
      };
      await store.drainPending();
    } finally {
      global.fetch = realFetch;
    }
    const rows = readFileSync(join(dataDir, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert(rows.length === 3, `All three candidates must persist despite the mid-loop throw. Got: ${rows.length}`);
    const validated = rows.filter((r) => r.state === "validated" && r.memoryId);
    assert(validated.length === 2, `The two embeddable candidates must be stamped validated. Got: ${validated.length}`);
    const memories = await store.list();
    assert(memories.length === 2, `Two memories must be created (the failed candidate makes none). Got: ${memories.length}`);
    const errors = readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert(errors.some((e) => e.candidateId), "The failed candidate must be logged with its candidateId to candidate-errors.jsonl.");
  });

  await stepAsync("A2-T04: remember() swallows a mirror-write failure and logs it, not fails the caller", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a2t04-mirror-"));
    // Point the Obsidian vault at a FILE, so writeObsidianNote's mkdir throws ENOTDIR mid-remember.
    const vaultFile = join(dataDir, "not-a-dir");
    writeFileSync(vaultFile, "x", "utf8");
    const store = await makeStore(dataDir, { obsidianVault: vaultFile });
    const realFetch = global.fetch;
    let result;
    try {
      global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ embeddings: [[0.1, 0.2]] }) });
      result = await store.remember({ title: "durable pref", summary: "keep it", content: "body", kind: "insight", project: "p", harness: "h" });
    } finally {
      global.fetch = realFetch;
    }
    assert(result?.memory?.id, "remember() must succeed despite the mirror failure.");
    const memories = await store.list();
    assert(memories.some((m) => m.id === result.memory.id), "The memory must be persisted even though its mirror write failed.");
    const errors = readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert(errors.some((e) => e.type === "mirror" && e.memoryId === result.memory.id), "A mirror-write failure must be logged as type:mirror to candidate-errors.jsonl.");
  });

  await stepAsync("A2-T05: re-deriving an identical candidate is deduped, not duplicated", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a2t05-dedup-"));
    const store = await makeStore(dataDir, { drainBudget: 5 });
    await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-07-04T00:00:00.000Z", cwd: "/repos/x", harness: "codex", payload: { prompt: "a durable lesson" } });
    await store.appendRawEvent({ event: "Stop", receivedAt: "2026-07-04T00:01:00.000Z", cwd: "/repos/x", harness: "codex", payload: { summary: "checkpoint" } });

    const candidate = { title: "Durable lesson", summary: "always do the thing", futureUse: "do the thing", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "user said so", kind: "insight" };
    const realFetch = global.fetch;
    try {
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes("/api/generate")) return { ok: true, status: 200, json: async () => ({ response: JSON.stringify({ candidates: [candidate] }) }) };
        if (u.includes("/api/embed")) return { ok: true, status: 200, json: async () => ({ embeddings: [[1, 0]] }) };
        throw new Error(`unexpected fetch: ${u}`);
      };
      await store.drainPending();
      // Re-drain the SAME checkpoint window: a retryable failure after a successful generate resets the
      // offset, so the next drain re-generates the identical candidate. It must be absorbed idempotently.
      const state = JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8"));
      writeFileSync(join(dataDir, "pipeline-state.json"), JSON.stringify({ ...state, checkpointOffset: 0 }), "utf8");
      await store.drainPending();
    } finally {
      global.fetch = realFetch;
    }
    const memories = await store.list();
    assert(memories.length === 1, `Re-deriving the identical candidate must not duplicate the memory. Got: ${memories.length}`);
    assert(memories[0].archiveCandidate === false, "A re-derivation duplicate must not poison its own original as contradicted.");
  });

  await stepAsync("A2-T05: a superseded memory does not block a new candidate's validation", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a2t05-superseded-"));
    const store = await makeStore(dataDir, { drainBudget: 5 });
    // A terminal (superseded) memory sharing the candidate's embedding but a different summary would,
    // under the old deprecated-only exclusion, block the candidate as a conflict AND get poisoned.
    const superseded = memoryTemplate({ id: "mem-superseded", state: "superseded", summary: "old superseded belief", embedding: [1, 0], embeddingDim: 2 });
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(superseded) + "\n", "utf8");
    await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-07-04T00:00:00.000Z", cwd: "/repos/x", harness: "codex", payload: { prompt: "fresh insight" } });
    await store.appendRawEvent({ event: "Stop", receivedAt: "2026-07-04T00:01:00.000Z", cwd: "/repos/x", harness: "codex", payload: { summary: "checkpoint" } });

    const candidate = { title: "Fresh insight", summary: "a brand new distinct belief", futureUse: "apply it", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "user said so", kind: "insight" };
    const realFetch = global.fetch;
    try {
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes("/api/generate")) return { ok: true, status: 200, json: async () => ({ response: JSON.stringify({ candidates: [candidate] }) }) };
        if (u.includes("/api/embed")) return { ok: true, status: 200, json: async () => ({ embeddings: [[1, 0]] }) };
        throw new Error(`unexpected fetch: ${u}`);
      };
      await store.drainPending();
    } finally {
      global.fetch = realFetch;
    }
    const memories = await store.list();
    assert(memories.some((m) => m.title === "Fresh insight" && m.state === "validated"), "A candidate must validate despite a superseded near-neighbor (superseded is terminal and must not block).");
    const terminal = memories.find((m) => m.id === "mem-superseded");
    assert(terminal && terminal.archiveCandidate === false, "A superseded memory must not be marked contradicted by a new candidate.");
  });

  await stepAsync("drain rotates the oldest events past the cap and keeps them resolvable (C4)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-rotate-"));
    const store = await makeStore(dataDir, { eventLogCap: 2 });
    // Five plain prompts (no correction hint, no checkpoint) so the event offset advances fully
    // offline; extraction/checkpoint rotation needs Ollama and is covered by the integration gate.
    const ids = ["ev-a", "ev-b", "ev-c", "ev-d", "ev-e"];
    for (const id of ids) {
      await store.appendRawEvent({ id, event: "UserPromptSubmit", receivedAt: `2026-06-30T00:0${ids.indexOf(id)}:00.000Z`, cwd: "/repos/beta", harness: "codex", payload: { prompt: "plain prompt with no hint" } });
    }
    await store.drainPending();

    const liveLines = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/);
    const archiveLines = readFileSync(join(dataDir, "hook-events.archive.jsonl"), "utf8").trim().split(/\r?\n/);
    assert(liveLines.length === 2, `Live log must be trimmed to the cap. Got: ${liveLines.length}`);
    assert(archiveLines.length === 3, `The 3 oldest events must be archived. Got: ${archiveLines.length}`);
    assert(archiveLines.map((line) => JSON.parse(line).id).join(",") === "ev-a,ev-b,ev-c", "Archive must hold the oldest events in order.");
    assert(liveLines.map((line) => JSON.parse(line).id).join(",") === "ev-d,ev-e", "Live log must keep the newest events.");
    // Offset decremented by the rotated count (was 5, minus 3), so drain never re-scans rotated events.
    const state = JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8"));
    assert(state.eventOffset === 2, `Event offset must decrement by the rotated count. Got: ${state.eventOffset}`);

    // A candidate's evidence ids resolve across rotation: one archived (ev-a), one still live (ev-e).
    const candidate = { evidence: { checkpointId: "none", eventIds: ["ev-a", "ev-e"], text: "", windowStart: "", windowEnd: "" } };
    const resolved = await store.resolveEvidence(candidate);
    assert(resolved.events.map((event) => event.id).join(",") === "ev-a,ev-e", "resolveEvidence must find evidence ids in both the archive and the live log (C4).");

    // A second drain is a no-op — the live log is already at the cap.
    await store.drainPending();
    assert(readFileSync(join(dataDir, "hook-events.archive.jsonl"), "utf8").trim().split(/\r?\n/).length === 3, "Rotation must not re-archive an already-capped live log.");
    assert(!existsSync(join(dataDir, "hook-events.jsonl.tmp")) && !existsSync(join(dataDir, "pipeline-state.json.tmp")), "Rotation writes must be atomic (no leftover .tmp).");
  });

  await stepAsync("rotation is deferred while a checkpoint is still pending extraction (C4)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-rotate-pending-"));
    const store = await makeStore(dataDir, { eventLogCap: 2 });
    // A Stop queues a checkpoint whose extraction window reaches back over the prior events. With
    // Ollama unreachable the checkpoint stays pending (retryable). Below 4× cap, rotation is deferred
    // in full so the pending window's events stay in the live log (A3-T05 bounded deferral only trips
    // once the log balloons past 4× cap — see the next step).
    await store.appendRawEvent({ id: "ev-0", event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/beta", harness: "codex", payload: { prompt: "plain prompt" } });
    await store.appendRawEvent({ id: "ev-1", event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/beta", harness: "codex", payload: { summary: "checkpoint" } });
    for (const id of ["ev-2", "ev-3", "ev-4"]) {
      await store.appendRawEvent({ id, event: "UserPromptSubmit", receivedAt: `2026-06-30T00:0${id.slice(-1)}:00.000Z`, cwd: "/repos/beta", harness: "codex", payload: { prompt: "plain prompt" } });
    }
    await store.drainPending(); // checkpoint extraction fails retryable → stays pending at offset 0
    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 0, "Setup: the checkpoint must be pending (offset 0) with Ollama down.");
    assert(!existsSync(join(dataDir, "hook-events.archive.jsonl")), "Rotation must be deferred while a checkpoint is pending, or its live extraction window loses evidence (C4).");
    assert(readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).length === 5, "The live log must stay intact while a checkpoint is pending.");
  });

  await stepAsync("bounded deferral: a pending checkpoint stops blocking rotation once the live log passes 4× cap (A3-T05)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-rotate-bounded-"));
    const store = await makeStore(dataDir, { eventLogCap: 2 });
    // Ollama is down, so the Stop checkpoint stays pending at offset 0 indefinitely. Before A3-T05 that
    // fully disabled rotation, letting the live event log grow without bound. With 4× cap = 8, ten events
    // must trip the bound: rotation proceeds despite the pending checkpoint, the live log shrinks, and
    // every event stays resolvable because extraction and resolveEvidence both read live + archive.
    const ids = [];
    for (let n = 1; n <= 9; n++) {
      const id = `ev-${n}`;
      ids.push(id);
      await store.appendRawEvent({ id, event: "UserPromptSubmit", receivedAt: `2026-06-30T00:0${n - 1}:00.000Z`, cwd: "/repos/beta", harness: "codex", payload: { prompt: "plain prompt with no hint" } });
    }
    // Stop is newest, so its extraction window reaches back over all nine prompts (a real window, not a
    // Stop-only bookkeeping one) — extraction dials Ollama, fails retryable, and the checkpoint stays pending.
    await store.appendRawEvent({ id: "ev-stop", event: "Stop", receivedAt: "2026-06-30T00:09:00.000Z", cwd: "/repos/beta", harness: "codex", payload: { summary: "checkpoint" } });
    await store.drainPending(); // checkpoint pending (Ollama down); live log = 10 > 4× cap → bounded rotation

    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 0, "Setup: the checkpoint must still be pending (offset 0) with Ollama down.");
    assert(existsSync(join(dataDir, "hook-events.archive.jsonl")), "Bounded deferral must rotate once the live log passes 4× cap, even with a checkpoint pending (A3-T05).");
    const liveLines = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/);
    assert(liveLines.length === 2, `The live log must shrink to the cap once the bound trips. Got: ${liveLines.length}`);
    // Data-loss invariant: every event — including the ones rotation moved to the archive — must stay
    // resolvable, which is the premise the extraction fix relies on. (extractFromCheckpoint now reads
    // live+archive too, so the pending window survives rotation, but driving a successful extraction
    // needs Ollama, so that read is exercised by the integration gate, not here.)
    const resolved = await store.resolveEvidence({ evidence: { checkpointId: "none", eventIds: ["ev-stop", ...ids], text: "", windowStart: "", windowEnd: "" } });
    assert(resolved.events.length === 10, `All 10 events must resolve across live + archive after bounded rotation. Got: ${resolved.events.length}`);
  });

  await stepAsync("drain budget: LLM-free advances never consume budget and report zero extractions (R10-D1)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-drain-budget-"));
    // budget=1 is the tightest cap. If free (empty-window) advances counted against it, only one marker
    // would drain per call; the whole point of the carve-out is that they don't.
    const store = await makeStore(dataDir, { drainBudget: 1 });
    // Five checkpoint markers pinned to a cwd that no live hook event shares → each is a cwd-scoped-empty
    // window: it advances as a poison-skip with NO LLM call (offline Ollama is never dialed). Written
    // straight to checkpoints.jsonl so no matching Stop event is logged that could fill the window.
    const markers = [0, 1, 2, 3, 4].map((n) => ({
      id: `cp-empty-${n}`, reason: "hook_precompact", receivedAt: `2026-06-30T00:0${n}:00.000Z`,
      harness: "codex", cwd: "/repos/no-live-events"
    }));
    writeFileSync(join(dataDir, "checkpoints.jsonl"), markers.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");

    const summary = await store.drainPending();
    assert(summary.extractions === 0, `Empty-window advances must cost zero extractions. Got: ${summary.extractions}`);
    assert(summary.checkpoints === 5, `All five free markers must advance in one drain despite budget=1. Got: ${summary.checkpoints}`);
    assert(summary.budgetExhausted === false, "A drain that never touched the budget must not report budgetExhausted (or process_pending would loop pointlessly).");
    const state = JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8"));
    assert(state.checkpointOffset === 5, `Free advances must carry the offset to the end in one call. Got: ${state.checkpointOffset}`);
    // Offline never reaches Ollama: the skips are logged as scoping-empty, never as extraction attempts.
    assert(!existsSync(join(dataDir, "candidates.jsonl")), "No candidate may be written when no extraction ran.");
  });

  await stepAsync("drain coalescing: a same-stream run extracts only its newest marker; a retryable outage holds the whole run (R10-D2)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-coalesce-retry-"));
    const store = await makeStore(dataDir); // ollamaHost is unreachable → extraction fails retryable
    // Three consecutive Stops on one (harness, cwd) stream, each with a real conversation event in its
    // slice so the extraction window is non-empty (an empty window would advance for free without ever
    // dialing Ollama). Coalescing must pick the NEWEST as the sole extraction; the older two advance with
    // no LLM call. Because the newest's extraction fails retryable (Ollama down), the whole run stays
    // pending — no partial advance — so the next drain re-attempts the same merged span.
    for (const n of [0, 1, 2]) {
      await store.appendRawEvent({ event: "AssistantMessage", receivedAt: `2026-06-30T00:0${2 * n}:00.000Z`, cwd: "/repos/beta", harness: "codex", payload: { text: `turn ${n}` } });
      await store.appendRawEvent({ event: "Stop", receivedAt: `2026-06-30T00:0${2 * n + 1}:00.000Z`, cwd: "/repos/beta", harness: "codex", payload: {} });
    }
    const checkpoints = readFileSync(join(dataDir, "checkpoints.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert(checkpoints.length === 3, `Setup: three Stop checkpoints. Got: ${checkpoints.length}`);

    await store.drainPending();

    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 0, "A retryable newest extraction must leave the whole coalesced run pending (offset 0).");
    const extractionErrors = readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line)).filter((entry) => typeof entry.checkpointId === "string");
    assert(extractionErrors.length === 1, `Only the newest marker of a same-stream run may attempt extraction. Got ${extractionErrors.length} attempts.`);
    assert(extractionErrors[0].checkpointId === checkpoints[2].id, "The sole extraction attempt must target the newest marker of the coalesced run (R10-D2).");
  });

  await stepAsync("drain coalescing: strong-echo credit still runs for every checkpoint in a coalesced run (R10-D2)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-coalesce-credit-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    // Three promoted memories, each recalled+used in a distinct turn of one stream. Each turn's extraction
    // window holds only a MemoryInjection event (excluded from extraction, R8-O2) → a cwd-scoped-empty
    // poison advance with no Ollama call, so the whole run advances offline. Coalescing means only the
    // newest reaches extraction, but the per-checkpoint echo credit must still fire for ALL THREE Stops.
    const mem = (id) => ({ ...memoryTemplate({ id, project: "beta", harness: "codex", usefulness: 0 }), state: "promoted" });
    writeFileSync(join(dataDir, "memories.jsonl"), ["mA", "mB", "mC"].map((id) => JSON.stringify(mem(id))).join("\n") + "\n", "utf8");
    // MemoryInjection events feed only the echo-credit path; they are excluded from the extraction window
    // (R8-O2), so each marker's window is empty. Stop markers are written straight to checkpoints.jsonl so
    // no Stop *event* lands in hook-events.jsonl to fill that window (which would dial Ollama).
    for (const [id, n] of [["mA", 0], ["mB", 1], ["mC", 2]]) {
      await store.appendRawEvent({ event: "MemoryInjection", receivedAt: `2026-06-30T00:0${2 * n}:00.000Z`, cwd: "/repos/beta", harness: "codex", injectedMemoryIds: [id] });
    }
    const markers = [["mA", 1], ["mB", 3], ["mC", 5]].map(([id, t]) => ({
      id: `cp-stop-${id}`, reason: "hook_stop", receivedAt: `2026-06-30T00:0${t}:00.000Z`,
      harness: "codex", cwd: "/repos/beta", payload: { usedMemoryIds: [id], sessionOutcome: "success" }
    }));
    writeFileSync(join(dataDir, "checkpoints.jsonl"), markers.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");

    const summary = await store.drainPending();
    assert(summary.extractions === 0, `Empty windows cost no extraction. Got: ${summary.extractions}`);
    assert(summary.coalesced === 2, `Two older markers of the three-marker run must be coalesced. Got: ${summary.coalesced}`);
    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 3, "The whole coalesced run must advance in one drain.");
    const useful = Object.fromEntries((await store.list()).map((memory) => [memory.id, memory.usefulness]));
    assert(useful.mA === 1 && useful.mB === 1 && useful.mC === 1, `Echo credit must fire per-checkpoint across the coalesced run. Got: ${JSON.stringify(useful)}`);
  });

  await stepAsync("drain lock: a fresh held lock makes the drain skip instantly; releasing it lets the same backlog drain (R10-D3)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-drain-lock-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    const drainLockPath = join(dataDir, ".drain.lock");
    // Five cwd-scoped-empty precompact markers advance for FREE offline (no Ollama). If the drain ran it
    // would carry the offset to 5, so "skipped" is observable as the offset staying put — no false green.
    const markers = [0, 1, 2, 3, 4].map((n) => ({
      id: `cp-${n}`, reason: "hook_precompact", receivedAt: `2026-06-30T00:0${n}:00.000Z`,
      harness: "codex", cwd: "/repos/no-live-events"
    }));
    writeFileSync(join(dataDir, "checkpoints.jsonl"), markers.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");

    // A fresh drain lock held by THIS live process → an entry drain must skip instantly (no wait, no steal).
    mkdirSync(drainLockPath);
    writeFileSync(join(drainLockPath, "meta.json"), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), "utf8");
    const skipped = await store.drainPending();
    assert(skipped.checkpoints === 0 && skipped.extractions === 0, `A held drain lock must make the drain skip. Got: ${JSON.stringify(skipped)}`);
    assert(skipped.budgetExhausted === false, "A skipped drain must not report budgetExhausted.");
    assert(!existsSync(join(dataDir, "pipeline-state.json")), "A skipped drain must not advance (or even write) the pipeline offset.");
    assert(existsSync(drainLockPath), "A skipping drainer must not release the holder's lock.");

    // Release the lock → the same backlog now drains fully, proving the lock was the only gate.
    rmSync(drainLockPath, { recursive: true, force: true });
    const drained = await store.drainPending();
    assert(drained.checkpoints === 5, `Once the drain lock is free the drain must proceed. Got: ${JSON.stringify(drained)}`);
    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 5, "The freed drain must carry the offset to the end.");
    assert(!existsSync(drainLockPath), "A completed drain must release its own drain lock.");
  });

  await stepAsync("drain lock: a stale (dead/timed-out) holder is stolen so a crashed drainer can't wedge the pipeline (R10-D3)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-drain-lock-stale-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    const drainLockPath = join(dataDir, ".drain.lock");
    writeFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify({ id: "cp-0", reason: "hook_precompact", receivedAt: "2026-06-30T00:00:00.000Z", harness: "codex", cwd: "/repos/no-live-events" }) + "\n", "utf8");
    // A drain lock older than the 5-min stale threshold (holder crashed mid-drain) must be reclaimable,
    // else one dead process would block every future drain forever.
    mkdirSync(drainLockPath);
    writeFileSync(join(drainLockPath, "meta.json"), JSON.stringify({ pid: process.pid, createdAt: new Date(Date.now() - 6 * 60_000).toISOString() }), "utf8");
    const drained = await store.drainPending();
    assert(drained.checkpoints === 1, `A stale drain lock must be stolen so the drain proceeds. Got: ${JSON.stringify(drained)}`);
    assert(!existsSync(drainLockPath), "A stolen stale drain lock must be released after the drain completes.");
  });

  await stepAsync("drainAll drains bookkeeping-only checkpoints to completion in one call (R16-S3)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-drainall-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    // Five cwd-scoped-empty precompact markers advance for FREE offline (no Ollama). drainAll must loop
    // zero times beyond the single round (budgetExhausted=false → stop) and carry the offset to the end.
    const markers = [0, 1, 2, 3, 4].map((n) => ({
      id: `cp-${n}`, reason: "hook_precompact", receivedAt: `2026-06-30T00:0${n}:00.000Z`,
      harness: "codex", cwd: "/repos/no-live-events"
    }));
    writeFileSync(join(dataDir, "checkpoints.jsonl"), markers.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
    const summary = await store.drainAll({ waitForLock: true });
    assert(summary.checkpoints === 5, `drainAll must advance all 5 markers. Got: ${JSON.stringify(summary)}`);
    assert(summary.extractions === 0, `Free advances must report zero extractions. Got: ${summary.extractions}`);
    assert(summary.rounds === 1, `A free-advance drain must complete in one round. Got: ${summary.rounds}`);
    assert(summary.stopReason === "empty", `drainAll must stop "empty" when the backlog is cleared. Got: ${summary.stopReason}`);
    assert(summary.failures === 0, `No failures on a clean bookkeeping drain. Got: ${summary.failures}`);
    assert(!("budgetExhausted" in summary), `drainAll aggregate must not leak the per-round budgetExhausted flag. Got: ${JSON.stringify(summary)}`);
    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 5, "drainAll must persist the offset to the end.");
  });

  await stepAsync("drainAll on an empty queue is a no-op that stops 'empty' (R16-S3)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-drainall-empty-"));
    const store = await makeStore(dataDir);
    const summary = await store.drainAll({ waitForLock: true });
    assert(summary.checkpoints === 0 && summary.extractions === 0, `An empty drainAll must be a no-op. Got: ${JSON.stringify(summary)}`);
    assert(summary.rounds === 1 && summary.stopReason === "empty", `An empty drainAll must stop "empty" after one round. Got: ${JSON.stringify(summary)}`);
  });

  await stepAsync("drain CLI env-less entry drains to completion and exits 0 (R16-S1)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-drain-cli-"));
    const markers = [0, 1, 2, 3, 4].map((n) => ({
      id: `cp-${n}`, reason: "hook_precompact", receivedAt: `2026-06-30T00:0${n}:00.000Z`,
      harness: "codex", cwd: "/repos/no-live-events"
    }));
    writeFileSync(join(dataDir, "checkpoints.jsonl"), markers.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
    // env-less: no OLLAMA_EXTRACT_MODEL baked — loadConfig resolves the ambient/persistent User env, same
    // as the hook. Bookkeeping-only markers advance without calling Ollama, so no daemon is needed.
    const stdout = execFileSync(process.execPath, [join(root, "dist", "drain.js")], {
      env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir }),
      encoding: "utf8"
    });
    assert(stdout.includes("5 checkpoint(s) advanced"), `drain CLI must report throughput. Got: ${stdout}`);
    assert(stdout.includes("0 extraction(s)"), `drain CLI must report zero extractions on a bookkeeping drain. Got: ${stdout}`);
    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 5, "drain CLI must persist the offset to the end.");
  });

  await stepAsync("drain CLI on an empty queue exits 0 with a zero-summary (R16-S1)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-drain-cli-empty-"));
    const stdout = execFileSync(process.execPath, [join(root, "dist", "drain.js")], {
      env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir }),
      encoding: "utf8"
    });
    assert(stdout.includes("0 checkpoint(s)"), `An empty drain CLI must report zero checkpoints. Got: ${stdout}`);
    // No pipeline-state.json is written when there is nothing to drain (no offset to persist).
  });

  await stepAsync("A2-T06: overshooting drain offsets are clamped to file length so the tail is not skipped", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a2t06-clamp-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    // Two cwd-scoped-empty precompact markers advance for FREE (no Ollama).
    const marker = (n) => ({ id: `cp-${n}`, reason: "hook_precompact", receivedAt: `2026-06-30T00:0${n}:00.000Z`, harness: "codex", cwd: "/repos/no-live-events" });
    writeFileSync(join(dataDir, "checkpoints.jsonl"), [marker(0), marker(1)].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
    // A raced rotation persisted overshooting offsets (larger than the files). Without a clamp the drain
    // sits at 999 forever (cpOffset never !== the stored 999, so it is never rewritten) and every future
    // marker is silently skipped.
    writeFileSync(join(dataDir, "pipeline-state.json"), JSON.stringify({ checkpointOffset: 999, eventOffset: 999 }), "utf8");
    await store.drainPending();
    const clamped = JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8"));
    assert(clamped.checkpointOffset === 2, `Overshooting checkpoint offset must clamp to file length. Got: ${clamped.checkpointOffset}`);
    assert(clamped.eventOffset === 0, `Overshooting event offset must clamp to the empty event log. Got: ${clamped.eventOffset}`);
    // A marker appended after the clamp is now drained, not skipped behind a stuck offset.
    appendFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify(marker(2)) + "\n", "utf8");
    await store.drainPending();
    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 3, "After clamping, a freshly appended marker drains instead of being skipped.");
  });

  await stepAsync("A2-T06: drain never throws even when its own error logging fails", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a2t06-neverthrow-"));
    const store = await makeStore(dataDir); // Ollama unreachable → the extraction error-logging path fires
    await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/x", harness: "codex", payload: { prompt: "a durable lesson" } });
    await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/x", harness: "codex", payload: { summary: "checkpoint" } });
    // Force EVERY candidate-errors.jsonl append to fail: making the path a directory turns appendFile into
    // EISDIR. The drain must still swallow the logging failure and resolve (fail-open, never throws).
    mkdirSync(join(dataDir, "candidate-errors.jsonl"));
    let threw = false;
    try {
      await store.drainPending();
    } catch {
      threw = true;
    }
    assert(!threw, "drainPending must swallow its own error-logging failure and never throw (fail-open contract).");
  });

  await stepAsync("A2-T06: a corrupt pipeline-state reset re-extracts but does not re-credit usefulness", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a2t06-reset-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    const mem = { ...memoryTemplate({ id: "mR", project: "beta", harness: "codex", usefulness: 0 }), state: "promoted" };
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(mem) + "\n", "utf8");
    // Injection evidence + a hook_stop marker carrying the payload echo → exactly one usefulness credit.
    await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/beta", harness: "codex", injectedMemoryIds: ["mR"] });
    const marker = { id: "cp-stop", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "codex", cwd: "/repos/beta", payload: { usedMemoryIds: ["mR"], sessionOutcome: "success" } };
    writeFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify(marker) + "\n", "utf8");

    await store.drainPending();
    const usefulnessAfter = async () => (await store.list()).find((m) => m.id === "mR").usefulness;
    assert((await usefulnessAfter()) === 1, "Setup: the first drain must credit usefulness once.");
    // Corrupt pipeline-state.json → offsets reset to 0. Re-extraction is gate-absorbed, but the
    // non-idempotent echo credit must NOT re-fire for the already-processed backlog.
    writeFileSync(join(dataDir, "pipeline-state.json"), "{ this is not json", "utf8");
    await store.drainPending();
    assert((await usefulnessAfter()) === 1, "A corrupt-state reset must not re-credit usefulness for an already-processed window.");
  });

  await stepAsync("A4-T02: a keyless Stop credits live injection evidence without reading the archive", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a4t02-livefirst-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    const live = { ...memoryTemplate({ id: "mLive", project: "beta", harness: "codex", usefulness: 0 }), state: "promoted" };
    const decoy = { ...memoryTemplate({ id: "mDecoy", project: "beta", harness: "codex", usefulness: 0 }), state: "promoted" };
    writeFileSync(join(dataDir, "memories.jsonl"), [live, decoy].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
    // Live injection names mLive. A DECOY injection sits in the archive inside the same temporal window and
    // names mDecoy — the Stop payload echoes BOTH. Old creditWindowEcho read live+archive and would credit
    // both; live-first (rung 3, keyless) reads only live, so the archived decoy's evidence is never seen.
    await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/beta", harness: "codex", injectedMemoryIds: ["mLive"] });
    writeFileSync(join(dataDir, "hook-events.archive.jsonl"), JSON.stringify({ id: "ev-decoy", event: "MemoryInjection", receivedAt: "2026-06-30T00:00:30.000Z", cwd: "/repos/beta", harness: "codex", injectedMemoryIds: ["mDecoy"] }) + "\n", "utf8");
    const marker = { id: "cp-stop", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "codex", cwd: "/repos/beta", payload: { usedMemoryIds: ["mLive", "mDecoy"], sessionOutcome: "success" } };
    writeFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify(marker) + "\n", "utf8");

    await store.drainPending();
    const byId = Object.fromEntries((await store.list()).map((m) => [m.id, m]));
    assert(byId["mLive"].usefulness === 1, "A keyless Stop must credit injection evidence present in the live log.");
    assert(byId["mDecoy"].usefulness === 0, "A keyless Stop must NOT read the archive — the archived decoy injection must not credit (A4-T02).");
  });

  await stepAsync("A4-T02: a keyed Stop still falls back to the archive when its injection was rotated out", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a4t02-keyedfallback-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    const mem = { ...memoryTemplate({ id: "mK", project: "beta", harness: "codex", usefulness: 0 }), state: "promoted" };
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(mem) + "\n", "utf8");
    // The keyed injection (echoNonce 11111111) lives ONLY in the archive — rotation moved it. Live has nothing
    // to match, so an explicitly-keyed Stop (recallPointer names context/11111111) must fall back to live+archive.
    // Nonces are 8 hex chars (randomUUID().slice(0,8)) so they match extractPointerNonces' anchored parse.
    writeFileSync(join(dataDir, "hook-events.archive.jsonl"), JSON.stringify({ id: "ev-k", event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/beta", harness: "codex", echoNonce: "11111111", injectedMemoryIds: ["mK"] }) + "\n", "utf8");
    const marker = { id: "cp-stop", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "codex", cwd: "/repos/beta", payload: { recallPointer: "see context/11111111.md", usedMemoryIds: ["mK"], sessionOutcome: "success" } };
    writeFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify(marker) + "\n", "utf8");

    await store.drainPending();
    assert((await store.list()).find((m) => m.id === "mK").usefulness === 1, "A keyed Stop whose injection is only in the archive must still credit via fallback (A4-T02).");
  });

  await stepAsync("A4-T02: a multi-nonce keyed Stop falls back when only some nonces are in live", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a4t02-partial-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    const m1 = { ...memoryTemplate({ id: "m1", project: "beta", harness: "codex", usefulness: 0 }), state: "promoted" };
    const m2 = { ...memoryTemplate({ id: "m2", project: "beta", harness: "codex", usefulness: 0 }), state: "promoted" };
    writeFileSync(join(dataDir, "memories.jsonl"), [m1, m2].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
    // The recallPointer names TWO nonces (11111111 live, 22222222 rotated to archive). `.some`-style presence
    // would find the live one and skip the archive, silently dropping the other's evidence; every named nonce
    // must resolve first. Nonces are 8 hex chars so they match extractPointerNonces' anchored parse.
    await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/beta", harness: "codex", echoNonce: "11111111", injectedMemoryIds: ["m1"] });
    writeFileSync(join(dataDir, "hook-events.archive.jsonl"), JSON.stringify({ id: "ev-n2", event: "MemoryInjection", receivedAt: "2026-06-30T00:00:10.000Z", cwd: "/repos/beta", harness: "codex", echoNonce: "22222222", injectedMemoryIds: ["m2"] }) + "\n", "utf8");
    const marker = { id: "cp-stop", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "codex", cwd: "/repos/beta", payload: { recallPointer: "context/11111111.md context/22222222.md", usedMemoryIds: ["m1", "m2"], sessionOutcome: "success" } };
    writeFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify(marker) + "\n", "utf8");

    await store.drainPending();
    const byId = Object.fromEntries((await store.list()).map((m) => [m.id, m]));
    assert(byId["m1"].usefulness === 1 && byId["m2"].usefulness === 1, "A partially-rotated multi-nonce pointer must fall back to the archive and credit every named injection (A4-T02).");
  });

  await stepAsync("A4-T02: pruneArchives bounds the archive to the newest retention window", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a4t02-prune-"));
    // eventLogCap 1 → archive retention window = 1 × 10 = 10. Empty live logs (nothing to drain or rotate)
    // so the drain's retention phase only prunes the archive. 12 archived records must trim to the newest 10.
    const store = await makeStore(dataDir, { eventLogCap: 1 });
    const archived = Array.from({ length: 12 }, (_, i) => JSON.stringify({ id: `ev-${i + 1}`, event: "PostToolUse", receivedAt: `2026-06-30T00:00:${String(i + 1).padStart(2, "0")}.000Z` }));
    writeFileSync(join(dataDir, "hook-events.archive.jsonl"), archived.join("\n") + "\n", "utf8");

    await store.drainPending();
    const kept = readFileSync(join(dataDir, "hook-events.archive.jsonl"), "utf8").trim().split(/\r?\n/);
    assert(kept.length === 10, `The archive must be pruned to the retention window. Got: ${kept.length}`);
    assert(kept.map((line) => JSON.parse(line).id).join(",") === "ev-3,ev-4,ev-5,ev-6,ev-7,ev-8,ev-9,ev-10,ev-11,ev-12", "Prune must keep the NEWEST records, dropping the oldest (A4-T02).");
  });

  await stepAsync("A4-T03: drain strips embeddings from terminal (deprecated/superseded) memories but keeps recallable ones intact", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a4t03-mem-"));
    const store = await makeStore(dataDir);
    // A promoted row (still recalled — must keep its embedding), and deprecated + superseded rows whose
    // embeddings are dead weight (recall never returns them). Empty live logs → drain only compacts.
    const rows = [
      memoryTemplate({ id: "m-live", state: "promoted", embedding: [0.1, 0.2, 0.3], embeddingDim: 3 }),
      memoryTemplate({ id: "m-dep", state: "deprecated", embedding: [0.4, 0.5, 0.6], embeddingDim: 3 }),
      memoryTemplate({ id: "m-sup", state: "superseded", embedding: [0.7, 0.8, 0.9], embeddingDim: 3 })
    ];
    writeFileSync(join(dataDir, "memories.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    await store.drainPending();
    const byId = Object.fromEntries((await store.list()).map((m) => [m.id, m]));
    assert(byId["m-live"].embedding.length === 3, "A promoted (recallable) memory must keep its embedding after compaction (A4-T03).");
    assert(!byId["m-dep"].embedding?.length && byId["m-dep"].embeddingDim === 0, "A deprecated memory's embedding must be stripped by drain compaction (A4-T03).");
    assert(!byId["m-sup"].embedding?.length && byId["m-sup"].embeddingDim === 0, "A superseded memory's embedding must be stripped by drain compaction (A4-T03).");
    // The row itself (metadata) must survive — list()/stats()/graph still need it.
    assert(Object.keys(byId).length === 3, "Compaction must strip embeddings in place, not drop the rows (A4-T03).");
  });

  await stepAsync("A4-T03: drain archives terminal candidates past the cap, keeps pending ones live (accept_candidate still finds them)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a4t03-cand-"));
    // cap 1 → only the newest candidate stays live regardless; older TERMINAL candidates archive, older
    // PENDING candidates stay live (accept_candidate must still rescue them).
    const store = await makeStore(dataDir, { eventLogCap: 1 });
    const candidate = (over) => ({ id: over.id, state: "candidate", title: "t", summary: "s", kind: "insight", project: "p", harness: "h", futureUse: "f", stability: "stable", confidence: "high", specificity: "specific", ephemeral: false, evidence: { text: "", checkpointId: "", eventIds: [], windowStart: "", windowEnd: "" }, extractorModel: "x", ...over });
    const rows = [
      candidate({ id: "c-new", state: "validated", memoryId: "m1", extractedAt: "2026-06-30T00:00:03.000Z" }), // newest → within cap → live
      candidate({ id: "c-terminal-old", state: "validated", memoryId: "m2", extractedAt: "2026-06-30T00:00:02.000Z" }), // terminal, outside cap → archive
      candidate({ id: "c-pending-old", state: "candidate", extractedAt: "2026-06-30T00:00:01.000Z" }) // pending, outside cap → stays live
    ];
    writeFileSync(join(dataDir, "candidates.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    await store.drainPending();
    const liveIds = (await store.listCandidates()).map((c) => c.id).sort();
    assert(liveIds.join(",") === "c-new,c-pending-old", `Live candidates must be the newest + all pending; terminal old ones archive. Got: ${liveIds.join(",")}`);
    const archived = readFileSync(join(dataDir, "candidates.archive.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l).id);
    assert(archived.join(",") === "c-terminal-old", `The terminal candidate past the cap must be archived. Got: ${archived.join(",")}`);
  });

  await stepAsync("A4-T03: drain caps candidate-errors.jsonl to the newest cap lines", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a4t03-errlog-"));
    const store = await makeStore(dataDir, { eventLogCap: 3 });
    const lines = Array.from({ length: 8 }, (_, i) => JSON.stringify({ type: "drain", n: i + 1 }));
    writeFileSync(join(dataDir, "candidate-errors.jsonl"), lines.join("\n") + "\n", "utf8");

    await store.drainPending();
    const kept = readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l).n);
    assert(kept.join(",") === "6,7,8", `candidate-errors.jsonl must cap to the newest cap lines. Got: ${kept.join(",")}`);
  });

  await stepAsync("begin_turn recalls register into an open session so finish_task credits them (F3)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-recall-credit-"));
    const store = await makeStore(dataDir);
    // A memory the open session did NOT recall at start (recalledMemoryIds empty). begin_turn later
    // surfaces it; without registration finish_task's usedMemoryIds ∩ recalledMemoryIds drops it.
    const mem = memoryTemplate({ id: "mem-recall-credit", project: "beta", harness: "codex", usefulness: 0 });
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(mem) + "\n", "utf8");
    const session = {
      id: "session-open-1", task: "ongoing", project: "beta", harness: "codex", tags: [],
      startedAt: "2026-06-30T00:00:00.000Z", status: "active", recalledMemoryIds: [], notes: []
    };
    writeFileSync(join(dataDir, "sessions.jsonl"), JSON.stringify(session) + "\n", "utf8");

    // A scope with no matching active session must be a no-op: never create a session, never throw.
    await store.registerRecalls(["mem-recall-credit"], { project: "beta", harness: "other" });
    const afterMiss = await store.listSessions();
    assert(afterMiss.length === 1, "registerRecalls must not create a session when none matches (F3).");
    assert(afterMiss[0].recalledMemoryIds.length === 0, "A non-matching scope must not touch any session (F3).");

    // A matching scope unions the id into the open session's recalledMemoryIds.
    await store.registerRecalls(["mem-recall-credit"], { project: "beta", harness: "codex" });
    assert((await store.listSessions())[0].recalledMemoryIds.includes("mem-recall-credit"), "begin_turn recalls must register into the open session (F3).");

    // With the id now inside the session, finish_task credits usefulness — the path the finding says
    // is disconnected. No learned/nextAction/failed ⇒ no new memory ⇒ no Ollama embed (offline-safe).
    const finishResult = await store.finishTask({ task: "ongoing", outcome: "done", project: "beta", harness: "codex", usedMemoryIds: ["mem-recall-credit", "mem-never-recalled"], checkpoint: false });
    assert((await store.list()).find((m) => m.id === "mem-recall-credit").usefulness === 1, "finish_task must credit a begin_turn-recalled id once it is registered (F3).");
    // A7-T06: finish_task reports how many of the echoed usedMemoryIds actually earned credit, so the
    // echo loop is verifiable (one of the two echoed ids was never recalled ⇒ credited 1 of 2).
    assert(finishResult.credited === 1 && finishResult.echoed === 2, `finish_task must report credited/echoed counts, got ${finishResult.credited}/${finishResult.echoed}.`);
  });

  await stepAsync("registerRecalls prefers the exact-task session so credit lands where finish_task looks (F3)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-recall-task-"));
    const store = await makeStore(dataDir);
    // Two active sessions, same project+harness, differing by task. finishTask.findSession prefers an
    // exact task match, so registerRecalls must too — else begin_turn(task=B) would union into the
    // newer session A while finishTask(task=B) credits against B, dropping the echo again.
    const older = { id: "session-B", task: "task-B", project: "beta", harness: "codex", tags: [], startedAt: "2026-06-30T00:00:00.000Z", status: "active", recalledMemoryIds: [], notes: [] };
    const newer = { id: "session-A", task: "task-A", project: "beta", harness: "codex", tags: [], startedAt: "2026-06-30T00:05:00.000Z", status: "active", recalledMemoryIds: [], notes: [] };
    writeFileSync(join(dataDir, "sessions.jsonl"), [older, newer].map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");

    await store.registerRecalls(["mem-x"], { task: "task-B", project: "beta", harness: "codex" });
    const byId = Object.fromEntries((await store.listSessions()).map((s) => [s.id, s]));
    assert(byId["session-B"].recalledMemoryIds.includes("mem-x"), "registerRecalls must target the exact-task session, not just the newest (F3).");
    assert(byId["session-A"].recalledMemoryIds.length === 0, "The newer non-matching-task session must be left untouched (F3).");
  });

  await stepAsync("finish_task on an already-finished session reports honestly, records nothing (A3-T10)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-already-finished-"));
    const store = await makeStore(dataDir);
    const done = { id: "session-done", task: "t", project: "beta", harness: "codex", tags: [], startedAt: "2026-06-30T00:00:00.000Z", finishedAt: "2026-06-30T00:01:00.000Z", status: "completed", recalledMemoryIds: [], notes: ["earlier outcome"] };
    writeFileSync(join(dataDir, "sessions.jsonl"), JSON.stringify(done) + "\n", "utf8");
    const result = await store.finishTask({ sessionId: "session-done", task: "t", outcome: "second call", learned: "x", checkpoint: false });
    assert(result.alreadyFinished === true && result.session?.id === "session-done", "finish_task on a finished session must signal alreadyFinished, not 'Updated session' (A3-T10).");
    assert(!result.memory, "finish_task on a finished session must not record a memory (A3-T10).");
    const after = (await store.listSessions())[0];
    assert(after.notes.length === 1 && after.status === "completed", "An already-finished session must be left untouched (A3-T10).");
  });

  await stepAsync("finish_task and registerRecalls refuse to guess among multiple active sessions (A3-T10)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-ambiguous-"));
    const store = await makeStore(dataDir);
    const a = { id: "sess-a", task: "task-a", project: "pa", harness: "codex", tags: [], startedAt: "2026-06-30T00:00:00.000Z", status: "active", recalledMemoryIds: [], notes: [] };
    const b = { id: "sess-b", task: "task-b", project: "pb", harness: "claude", tags: [], startedAt: "2026-06-30T00:05:00.000Z", status: "active", recalledMemoryIds: [], notes: [] };
    writeFileSync(join(dataDir, "sessions.jsonl"), [a, b].map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");

    // No sessionId, no scope, and no exact task match ⇒ finish_task must refuse rather than close a
    // guessed active session (parallel relay waves share the store).
    const result = await store.finishTask({ task: "unrelated", outcome: "done", checkpoint: false });
    assert(result.ambiguous === true && !result.session, "finish_task must return ambiguous, not pick an arbitrary active session (A3-T10).");
    const stillActive = await store.listSessions();
    assert(stillActive.every((s) => s.status === "active"), "An ambiguous finish_task must not close any session (A3-T10).");

    // registerRecalls under the same ambiguity must skip registration.
    await store.registerRecalls(["mem-x"], { task: "unrelated" });
    assert((await store.listSessions()).every((s) => s.recalledMemoryIds.length === 0), "An ambiguous registerRecalls must not register into a guessed session (A3-T10).");
  });

  await stepAsync("start_task without project recalls unfiltered but records the default on the session (A3-T10)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-start-unfiltered-"));
    const store = await makeStore(dataDir);
    // Spy on the instance search: start_task must pass an undefined project filter (begin_turn parity),
    // not the literal "unknown-project" default, or every real project memory is excluded.
    let captured;
    store.search = async (_task, opts) => { captured = opts; return []; };
    await store.startTask({ task: "t", harness: "codex" });
    assert(captured.project === undefined, "start_task must not pass a defaulted project filter to search (A3-T10).");
    const session = (await store.listSessions())[0];
    assert(session.project === "unknown-project", "The session record still keeps the unknown-project default (A3-T10).");
  });

  await stepAsync("session/candidate reads normalize malformed rows instead of crashing (A3-T10)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-read-normalize-"));
    const store = await makeStore(dataDir);
    // A session row missing notes/recalledMemoryIds/tags plus an unaddressable (no-id) row.
    const bare = { id: "sess-bare", task: "t", project: "p", harness: "codex", startedAt: "2026-06-30T00:00:00.000Z", status: "active" };
    writeFileSync(join(dataDir, "sessions.jsonl"), [JSON.stringify(bare), JSON.stringify({ task: "no-id" })].join("\n") + "\n", "utf8");
    const sessions = await store.listSessions();
    assert(sessions.length === 1 && sessions[0].id === "sess-bare", "A no-id session row must be quarantined, the rest normalized (A3-T10).");
    assert(Array.isArray(sessions[0].notes) && Array.isArray(sessions[0].recalledMemoryIds) && Array.isArray(sessions[0].tags), "Missing array fields must default to [] (A3-T10).");
    // finish_task must not crash on the notes-less row (it would .push into undefined pre-fix).
    const finished = await store.finishTask({ sessionId: "sess-bare", task: "t", outcome: "closed", checkpoint: false });
    assert(finished.session?.status === "completed", "finish_task must complete a normalized notes-less session (A3-T10).");

    // A candidate row missing extractedAt plus a no-id row.
    const cand = { id: "cand-1", state: "candidate", title: "c", summary: "s", kind: "insight", project: "p", harness: "codex", futureUse: "", stability: "low", confidence: "low", specificity: "vague", ephemeral: false, evidence: { text: "", checkpointId: "", eventIds: [], windowStart: "", windowEnd: "" }, extractorModel: "m" };
    writeFileSync(join(dataDir, "candidates.jsonl"), [JSON.stringify(cand), JSON.stringify({ state: "candidate" })].join("\n") + "\n", "utf8");
    const candidates = await store.listCandidates();
    assert(candidates.length === 1 && candidates[0].id === "cand-1" && candidates[0].extractedAt === "", "A missing extractedAt must default to '' and a no-id candidate be quarantined (A3-T10).");
  });

  await stepAsync("memory reads normalize partial rows and quarantine unrecoverable ones with a reason (P6/T6)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-memory-normalize-"));
    const store = await makeStore(dataDir);
    const good = memoryTemplate({ id: "mem-good" });
    // Recoverable: occurredAt/updatedAt missing but createdAt present — occurredAt recovers from it.
    const noOccurred = memoryTemplate({ id: "mem-no-occurred", createdAt: "2026-07-01T00:00:00.000Z" });
    delete noOccurred.occurredAt;
    delete noOccurred.updatedAt;
    // Recoverable: garbage kind/state/arrays/embedding get safe defaults instead of crashing consumers.
    const mangled = memoryTemplate({ id: "mem-mangled", kind: "bogus-kind", state: 42, tags: "not-an-array", related: null, embedding: "garbage", embeddingDim: 7 });
    // Unrecoverable: no id / no timestamp at all ⇒ quarantined with a reason, never crash list().
    const noId = memoryTemplate({ title: "no id row" });
    delete noId.id;
    const noTime = memoryTemplate({ id: "mem-no-time" });
    delete noTime.occurredAt;
    delete noTime.createdAt;
    delete noTime.updatedAt;
    writeFileSync(join(dataDir, "memories.jsonl"), [good, noOccurred, mangled, noId, noTime].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");

    const listed = await store.list();
    assert(listed.length === 3, "Recoverable rows must survive, unrecoverable ones must be skipped (P6).");
    assert(listed[0].id === "mem-no-occurred", "A missing occurredAt must recover from createdAt and sort normally (P6).");
    const bad = listed.find((m) => m.id === "mem-mangled");
    assert(Array.isArray(bad.tags) && Array.isArray(bad.related), "Non-array tags/related must normalize to arrays (P6).");
    assert(bad.kind === "insight" && bad.state === "candidate", "Unknown kind/state must fall back to insight/candidate (P6).");
    assert(bad.embedding === undefined && bad.embeddingDim === 0, "A non-array embedding must be dropped with dim 0 so the search dim filter excludes it (P6).");

    const quarantined = readFileSync(join(dataDir, "corrupt-lines.jsonl"), "utf8");
    assert(quarantined.includes("mem-no-time") && quarantined.includes("no recoverable timestamp"), "A timestamp-less row must be quarantined with a reason (P6).");
    assert(quarantined.includes("no id row") && quarantined.includes("missing id"), "An id-less row must be quarantined with a reason (P6).");
    assert(quarantined.includes('"sourceFile":"memories.jsonl"'), "Quarantine record must name the source file (P6).");
    // A repeated read must not re-append the same quarantined rows (same dedup contract as S2).
    await store.list();
    const occurrences = readFileSync(join(dataDir, "corrupt-lines.jsonl"), "utf8").split("mem-no-time").length - 1;
    assert(occurrences === 1, "Repeated reads must not duplicate quarantine entries (P6).");
  });

  await stepAsync("promoted sidecar failure logs lock-free without stalling the committed mutation (P7/T6)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-sidecar-lock-"));
    const store = await makeStore(dataDir);
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(memoryTemplate({ id: "mem-sidecar" })) + "\n", "utf8");
    // A directory squatting on the sidecar path makes atomicWrite's rename fail deterministically.
    mkdirSync(join(dataDir, "memories.promoted.jsonl"));

    const startedAt = Date.now();
    const result = await store.transitionMemory("mem-sidecar", "deprecated", "sidecar failure test");
    const elapsedMs = Date.now() - startedAt;
    assert(result.memory?.state === "deprecated", "The source-of-truth mutation must succeed despite the sidecar failure (P7).");
    // Pre-fix the error path re-entered the held write lock and stalled ~30s before self-stealing it.
    assert(elapsedMs < 10_000, `Sidecar failure must not stall the mutation on the write lock (took ${elapsedMs}ms) (P7).`);
    const errors = readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8");
    assert(errors.includes("promoted-sidecar"), "The sidecar failure must still land in the diagnostic log (P7).");
  });

}
