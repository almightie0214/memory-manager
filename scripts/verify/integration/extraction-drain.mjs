import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { root, sanitizedEnv } from "../../verify-lib.mjs";

export const expectedSteps = [
  "R9: an oversized window trims to the ctx budget, plumbs num_ctx, and cites only included events",
  "mixed-usage: a cwd-scoped checkpoint with no matching events skips extraction (F1 cross-project guard)",
  "a begin_turn tool call drains the queued checkpoint into candidates (V1 drain-on-tool-call)",
  "drain budget caps LLM extractions per call; process_pending loops until empty (R10-D1)",
  "free (non-hint) event scans advance eventOffset without budget; a hint event still charges (R19-T02)",
  "drain deadline: mid-generate deadline holds the checkpoint pending; post-persist deadline advances and defers candidates (T4)",
  "drain surfaces poison failures; process_pending reports them honestly (A3-T03)",
  "drain CLI drains a real content backlog via Ollama and exits 0; retryable outage also exits 0 (R16-S1)",
  "drain coalescing: a same-stream run makes one extraction whose evidence spans the merged window (R10-D2)",
  "extraction window excludes MM-internal McpRecall/MemoryInjection events (R8-O2)",
  "five search-serving tools each emit exactly one McpRecall event (R8-O1)"
];

export async function runSuite({ helpers, input }) {
  const { assert, assertRejects, mkdtempSync, step, stepAsync } = helpers;
  const dataDir = input.tempRoot;
  const env = sanitizedEnv({
    MEMORY_MANAGER_DATA_DIR: dataDir,
    OLLAMA_HOST: input.config.ollamaHost ?? "http://localhost:11434",
    OLLAMA_EMBED_MODEL: input.config.embedModel ?? "nomic-embed-text",
    OLLAMA_EXTRACT_MODEL: input.config.extractModel ?? "qwen3:8b",
    SELF_IMPROVE_HOOK_MODE: "smart"
  });

  await stepAsync("R9: an oversized window trims to the ctx budget, plumbs num_ctx, and cites only included events", async () => {
    const budgetDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-ctxbudget-"));
    let generateBody;
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        if (request.url !== "/api/generate") {
          response.writeHead(404).end();
          return;
        }
        generateBody = JSON.parse(body);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            response: JSON.stringify({
              candidates: [
                {
                  title: "Prefer lifecycle hooks",
                  summary: "The user prefers lifecycle hooks for automatic memory capture.",
                  futureUse: "Use hooks when wiring automatic memory capture.",
                  stability: "high",
                  confidence: "high",
                  specificity: "specific",
                  ephemeral: false,
                  evidence: "UserPromptSubmit requested lifecycle hooks."
                }
              ]
            })
          })
        );
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: budgetDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract",
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(budgetDir, "graphify"),
        hookMode: "smart",
        minScore: 0,
        extractCtx: 2048 // budget = 2048 − 1536 = 512 tokens; a Korean-heavy window far exceeds it
      });
      // 30 events (ids event-00..event-29, oldest→newest). Each is small enough that several fit, but
      // 30 + the candidatePrompt preamble far exceed the 512-token budget, so the oldest must drop and
      // a newest suffix (more than one event) survives.
      for (let i = 0; i < 30; i++) {
        await store.appendRawEvent({
          id: `event-${String(i).padStart(2, "0")}`,
          event: "UserPromptSubmit",
          receivedAt: `2026-06-30T00:${String(i).padStart(2, "0")}:00.000Z`,
          cwd: "/repos/alpha-project",
          harness: "codex",
          payload: { prompt: `이벤트 ${i}: 라이프사이클 훅 선호` }
        });
      }
      await store.appendRawEvent({
        event: "Stop",
        receivedAt: "2026-06-30T01:00:00.000Z",
        cwd: "/repos/alpha-project",
        harness: "codex",
        payload: { summary: "checkpoint" }
      });
      await store.drainPending();
      assert(generateBody, "Extraction must have reached the stub /api/generate.");
      assert(generateBody.options?.num_ctx === 2048, `num_ctx must be plumbed into the request body. Got: ${JSON.stringify(generateBody.options)}`);
      assert(generateBody.options?.num_predict === 1536, "num_predict (response reserve) must be plumbed into the request body.");
      assert(/\[\d+ older events omitted to fit the context budget\]/.test(generateBody.prompt), "An oversized prompt must carry the loud omission note.");
      const candidate = JSON.parse(readFileSync(join(budgetDir, "candidates.jsonl"), "utf8").trim());
      assert(candidate.evidence.eventIds.length > 1 && candidate.evidence.eventIds.length < 30, "Evidence must cite a trimmed subset (more than the single-event floor) of the 30 events.");
      assert(!candidate.evidence.eventIds.includes("event-00"), "Evidence must not cite the oldest, omitted event.");
      assert(candidate.evidence.eventIds.includes("event-29"), "Evidence must cite the newest, always-included event.");
      // windowStart reflects the kept window's first event, not the omitted oldest one.
      assert(candidate.evidence.windowStart !== "2026-06-30T00:00:00.000Z", "windowStart must reflect only included events.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("mixed-usage: a cwd-scoped checkpoint with no matching events skips extraction (F1 cross-project guard)", async () => {
    // R4 §Acceptance: extraction never attributes a memory to the wrong project. Two repos share
    // one dataDir. Repo alpha has hooks (live events, cwd=/repos/alpha). Repo beta is hook-less and
    // its finish_task(repoDir=/repos/beta) queues a checkpoint whose cwd matches ZERO events. The
    // unconditional fallback would have extracted alpha's events and tagged them project=beta.
    const mixedDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-mixed-"));
    let generateHit = false;
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        if (request.url !== "/api/generate") {
          response.writeHead(404).end();
          return;
        }
        // If reached, the guard failed: emit a would-be candidate so the wrong-project attribution
        // is observable as a candidates.jsonl file.
        generateHit = true;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [
          { title: "Leaked from alpha", summary: "This alpha memory must not be tagged project=beta.", futureUse: "n/a", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "alpha event window" }
        ] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: mixedDir, ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(mixedDir, "graphify"), hookMode: "smart", minScore: 0
      });
      // Repo alpha's live hook events (UserPromptSubmit does not itself create a checkpoint).
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { prompt: "Always prefer lifecycle hooks for automatic memory capture" } });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { prompt: "More alpha conversation" } });
      // Repo beta's hook-less finish_task marker: same harness, cwd that matches no live event.
      writeFileSync(join(mixedDir, "checkpoints.jsonl"), JSON.stringify({ id: "checkpoint-beta", reason: "explicit_finish_task", receivedAt: "2026-06-30T00:05:00.000Z", harness: "codex", cwd: "/repos/beta" }) + "\n");
      await store.drainPending();
      assert(!generateHit, "A cwd-scoped checkpoint with no matching events must skip extraction, not fall back to another repo's window (F1).");
      assert(!existsSync(join(mixedDir, "candidates.jsonl")), "Skipped extraction must produce no candidates — alpha's events must not be tagged project=beta (F1).");
      const errors = readFileSync(join(mixedDir, "candidate-errors.jsonl"), "utf8").trim();
      assert(errors.includes("checkpoint-beta") && errors.includes("scoping-empty"), `The skipped marker must be logged to candidate-errors. Got: ${errors}`);
      // Poison advance: a second drain does not retry the skipped marker.
      await store.drainPending();
      assert(readFileSync(join(mixedDir, "candidate-errors.jsonl"), "utf8").trim().split(/\r?\n/).length === 1, "The skipped marker must advance as poison, not be retried on the next drain (F1).");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("a begin_turn tool call drains the queued checkpoint into candidates (V1 drain-on-tool-call)", async () => {
    // Every other extraction test calls store.drainPending() directly. This one proves the wiring
    // the design promises (P6): an MCP *tool call* is itself a drain entrypoint. A checkpoint marker
    // is queued the way the hook queues it (raw events only, no inline derivation), then a real
    // begin_turn call over the MCP client must extract it — with zero explicit drainPending().
    const drainDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-drain-tool-"));
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        if (request.url !== "/api/generate") {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [
          { title: "Drain on tool call", summary: "Derivation drains on the next MCP tool call.", futureUse: "Recall when wiring the lazy drain.", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "Checkpoint marker queued by the hook." }
        ] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ollamaHost = `http://127.0.0.1:${server.address().port}`;
    const drainClient = new Client({ name: "self-improvement-memory-verify-drain", version: "0.0.0" });
    const drainTransport = new StdioClientTransport({
      command: "node",
      args: [join(root, "dist", "index.js")],
      env: { ...env, MEMORY_MANAGER_DATA_DIR: drainDir, OLLAMA_HOST: ollamaHost, OLLAMA_EMBED_MODEL: "unused", OLLAMA_EXTRACT_MODEL: "test-extract", SELF_IMPROVE_MIN_SCORE: "0" }
    });
    try {
      // Queue the checkpoint marker exactly as the hook does: raw events, no derivation. Same
      // harness+cwd on both events so the checkpoint's extraction window is not filtered empty (P8).
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const seedStore = new MemoryStore({
        dataDir: drainDir, ollamaHost, embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(drainDir, "graphify"), hookMode: "smart", minScore: 0
      });
      await seedStore.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/drain", harness: "codex", payload: { prompt: "Drain derivation on the next tool call." } });
      await seedStore.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/drain", harness: "codex", payload: { summary: "checkpoint" } });
      assert(!existsSync(join(drainDir, "candidates.jsonl")), "A queued checkpoint marker must not derive candidates until a tool call drains it (P6).");

      await drainClient.connect(drainTransport);
      // begin_turn is a drain entrypoint; the call itself must extract the queued checkpoint. No
      // explicit drainPending() anywhere in this test.
      await drainClient.callTool({ name: "begin_turn", arguments: { task: "unrelated turn task", project: "drain", harness: "codex", limit: 3 } });
      assert(existsSync(join(drainDir, "candidates.jsonl")), "A begin_turn tool call must drain the queued checkpoint into candidates (V1 drain-on-tool-call).");
      const candidate = JSON.parse(readFileSync(join(drainDir, "candidates.jsonl"), "utf8").trim());
      assert(candidate.title === "Drain on tool call", `The drained candidate must come from the queued checkpoint window. Got: ${candidate.title}`);
      assert(existsSync(join(drainDir, "pipeline-state.json")), "A tool-triggered drain must persist its progress offsets (P6).");
    } finally {
      await drainClient.close().catch(() => {});
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("drain budget caps LLM extractions per call; process_pending loops until empty (R10-D1)", async () => {
    // A stub Ollama that always succeeds with an empty candidate set: each checkpoint's extraction
    // returns cleanly (advancing + consuming one budget unit) without writing a candidate, so the test
    // isolates budget counting from candidate content.
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ollamaHost = `http://127.0.0.1:${server.address().port}`;
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    // Seed five hook_stop checkpoints on DISTINCT streams (one cwd each) so R10-D2 coalescing does not
    // collapse them — this test isolates the budget cap, which only bites when each marker is its own
    // extraction. (Same-stream coalescing is covered by the offline R10-D2 cases.)
    const seed = async (dir) => {
      const store = new MemoryStore({
        dataDir: dir, ollamaHost, embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dir, "graphify"), hookMode: "smart", minScore: 0, drainBudget: 2
      });
      for (let n = 0; n < 5; n++) {
        await store.appendRawEvent({ event: "Stop", receivedAt: `2026-06-30T00:0${n}:00.000Z`, cwd: `/repos/backlog-${n}`, harness: "codex", payload: { summary: `checkpoint ${n}` } });
      }
      return store;
    };
    try {
      // Part A — one drainPending() extracts at most `budget` (2) checkpoints; the rest wait. Offsets
      // advance monotonically across calls and no marker is lost.
      const dirA = mkdtempSync(join(tmpdir(), "self-improvement-memory-budget-"));
      const storeA = await seed(dirA);
      const offset = () => JSON.parse(readFileSync(join(dirA, "pipeline-state.json"), "utf8")).checkpointOffset;

      const r1 = await storeA.drainPending();
      assert(r1.extractions === 2, `First drain must make exactly budget (2) extractions. Got: ${r1.extractions}`);
      assert(r1.checkpoints === 2 && offset() === 2, `First drain must advance exactly 2 markers. Got offset: ${offset()}`);
      assert(r1.budgetExhausted === true, "A budget-limited drain with markers still pending must report budgetExhausted.");

      const r2 = await storeA.drainPending();
      assert(r2.extractions === 2 && offset() === 4, `Second drain must advance to 4. Got offset: ${offset()}`);
      assert(r2.budgetExhausted === true, "Still one marker pending → budgetExhausted.");

      const r3 = await storeA.drainPending();
      assert(r3.extractions === 1 && offset() === 5, `Final drain must clear the last marker (offset 5). Got: ${offset()}`);
      assert(r3.budgetExhausted === false, "The backlog is drained → not budgetExhausted, so process_pending stops looping.");

      // Part B — process_pending is the drain-it-all valve: one tool call loops rounds until empty and
      // reports throughput. Fresh dir + real MCP server process pointed at the same stub Ollama.
      const dirB = mkdtempSync(join(tmpdir(), "self-improvement-memory-budget-pp-"));
      await seed(dirB);
      const ppClient = new Client({ name: "self-improvement-memory-verify-pp", version: "0.0.0" });
      const ppTransport = new StdioClientTransport({
        command: "node",
        args: [join(root, "dist", "index.js")],
        env: { ...env, MEMORY_MANAGER_DATA_DIR: dirB, OLLAMA_HOST: ollamaHost, OLLAMA_EMBED_MODEL: "unused", OLLAMA_EXTRACT_MODEL: "test-extract", SELF_IMPROVE_MIN_SCORE: "0", SELF_IMPROVE_DRAIN_BUDGET: "2" }
      });
      try {
        await ppClient.connect(ppTransport);
        const result = await ppClient.callTool({ name: "process_pending", arguments: {} });
        const text = result.content?.[0]?.text ?? "";
        assert(JSON.parse(readFileSync(join(dirB, "pipeline-state.json"), "utf8")).checkpointOffset === 5, "process_pending must drain the whole backlog in one call, budget notwithstanding.");
        assert(text.includes("5 checkpoint(s) advanced") && text.includes("5 extraction(s)"), `process_pending must report throughput. Got: ${text}`);
      } finally {
        await ppClient.close().catch(() => {});
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("free (non-hint) event scans advance eventOffset without budget; a hint event still charges (R19-T02)", async () => {
    // R19-T02 (docs/reports/2026-07-11-r19-health.md §2.4): phase (b)'s loop used to require
    // remaining > 0 even for free advances, so a standing checkpoint backlog that exhausted the budget
    // in phase (a) starved the event cursor at head-of-line — eventOffset froze while events kept
    // arriving. A budget-dry drain must now still free-scan non-hint events to the end, stopping only
    // AT a correction-hint event (the one advance that commits a chargeable generate); the hint stays
    // pending so budgetExhausted stays true and drainAll opens the next round.
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ollamaHost = `http://127.0.0.1:${server.address().port}`;
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    try {
      const dir = mkdtempSync(join(tmpdir(), "self-improvement-memory-freescan-"));
      const store = new MemoryStore({
        dataDir: dir, ollamaHost, embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dir, "graphify"), hookMode: "smart", minScore: 0, drainBudget: 1
      });
      // One checkpoint (its extraction consumes the whole budget of 1), then free events with a
      // correction-hint prompt at index 3 and one more free event behind it.
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/freescan", harness: "codex", payload: { summary: "checkpoint" } });
      await store.appendRawEvent({ event: "PostToolUse", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/freescan", harness: "codex", payload: { tool: "Bash" } });
      await store.appendRawEvent({ event: "PostToolUse", receivedAt: "2026-06-30T00:02:00.000Z", cwd: "/repos/freescan", harness: "codex", payload: { tool: "Read" } });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:03:00.000Z", cwd: "/repos/freescan", harness: "codex", payload: { prompt: "correction: 그게 아니라 그 기억이 아니야" } });
      await store.appendRawEvent({ event: "PostToolUse", receivedAt: "2026-06-30T00:04:00.000Z", cwd: "/repos/freescan", harness: "codex", payload: { tool: "Edit" } });
      const state = () => JSON.parse(readFileSync(join(dir, "pipeline-state.json"), "utf8"));

      const r1 = await store.drainPending();
      assert(r1.extractions === 1, `Phase (a) must consume the whole budget (1). Got: ${r1.extractions}`);
      assert(state().checkpointOffset === 1, `The checkpoint must advance. Got: ${state().checkpointOffset}`);
      assert(state().eventOffset === 3, `A budget-dry drain must free-scan to the hint event (offset 3), not freeze at 0. Got: ${state().eventOffset}`);
      assert(r1.budgetExhausted === true, "The pending hint event must keep budgetExhausted true so drainAll opens another round.");

      const r2 = await store.drainPending();
      assert(r2.extractions === 1, `The hint classification must charge the budget. Got: ${r2.extractions}`);
      assert(state().eventOffset === 5, `After the hint, the trailing free event must advance budget-free to the end. Got: ${state().eventOffset}`);
      assert(r2.budgetExhausted === false, "Nothing pending after the second round.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("drain deadline: mid-generate deadline holds the checkpoint pending; post-persist deadline advances and defers candidates (T4)", async () => {
    // T4 (design plan §T4/§6): the drain budget counts generate calls only, so one extraction
    // (generate ≤60s + up to 10 candidate embeds ×15s) could exceed the MCP 120s tool timeout. An
    // absolute deadline now bounds the generate call and each candidate embed. The two deadline
    // moments have different checkpoint semantics:
    //   (A) deadline during generate → NOTHING durable yet → checkpoint stays PENDING (evidence
    //       window must not be lost), stopReason "deadline"; a later drain retries the same marker.
    //   (B) deadline during candidate validation → candidates.jsonl is already durable → checkpoint
    //       ADVANCES (no duplicate re-extraction) and the unvalidated candidates stay in the review
    //       queue, reported as deferredCandidates.
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let generateCalls = 0;
    let generateDelayMs = 0;
    let embedDelayMs = 0;
    const candidateJson = JSON.stringify({
      candidates: [1, 2, 3].map((n) => ({
        title: `Deadline candidate ${n}`,
        summary: `Deadline test candidate number ${n}.`,
        futureUse: "Cover the deferred-candidate path.",
        stability: "high", confidence: "high", specificity: "specific", ephemeral: false,
        evidence: "T4 deadline fixture."
      }))
    });
    const server = createServer((request, response) => {
      // Deadline-aborted fetches tear the socket down mid-response — swallow, don't crash the stub.
      request.on("error", () => {});
      response.on("error", () => {});
      request.resume();
      request.on("end", async () => {
        try {
          if (request.url === "/api/embed") {
            if (embedDelayMs) await sleep(embedDelayMs);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
            return;
          }
          generateCalls++;
          if (generateDelayMs) await sleep(generateDelayMs);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ response: candidateJson }));
        } catch {}
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ollamaHost = `http://127.0.0.1:${server.address().port}`;
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    const seed = async (dir, cwd) => {
      const store = new MemoryStore({
        dataDir: dir, ollamaHost, embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dir, "graphify"), hookMode: "smart", minScore: 0, drainBudget: 5
      });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd, harness: "codex", payload: { prompt: "durable deadline evidence" } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd, harness: "codex", payload: { summary: "checkpoint" } });
      return store;
    };
    try {
      // Part A — generate slower than the remaining window: abort at the deadline, checkpoint pending.
      const dirA = mkdtempSync(join(tmpdir(), "self-improvement-memory-deadline-gen-"));
      const storeA = await seed(dirA, "/repos/deadline-gen");
      generateDelayMs = 1500;
      const t0 = Date.now();
      const summaryA = await storeA.drainPending({ deadlineAt: Date.now() + 250 });
      const elapsedA = Date.now() - t0;
      assert(summaryA.stopReason === "deadline", `A mid-generate deadline must stop with stopReason "deadline". Got: ${JSON.stringify(summaryA)}`);
      assert(summaryA.checkpoints === 0, `A mid-generate deadline must NOT advance the checkpoint (evidence window stays pending). Got: ${JSON.stringify(summaryA)}`);
      assert(elapsedA < 1400, `The deadline must abort the in-flight generate, not wait it out. Elapsed: ${elapsedA}ms`);
      assert(!existsSync(join(dirA, "candidates.jsonl")), "A mid-generate deadline persisted nothing — no candidates file yet.");
      // The same marker retries on the next (unbounded) drain — the window was not lost.
      generateDelayMs = 0;
      const retryA = await storeA.drainPending();
      assert(retryA.stopReason === "empty" && retryA.checkpoints === 1, `The pending marker must extract on the next drain. Got: ${JSON.stringify(retryA)}`);
      assert(readFileSync(join(dirA, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).length === 3, "The retried extraction must persist the window's candidates.");

      // Part B — fast generate, slow embeds: candidates are durable, so the deadline advances the
      // checkpoint and defers the unvalidated candidates to the review queue.
      const dirB = mkdtempSync(join(tmpdir(), "self-improvement-memory-deadline-embed-"));
      const storeB = await seed(dirB, "/repos/deadline-embed");
      generateCalls = 0;
      embedDelayMs = 1500;
      const summaryB = await storeB.drainPending({ deadlineAt: Date.now() + 250 });
      assert(summaryB.stopReason === "deadline", `A post-persist deadline must stop with stopReason "deadline". Got: ${JSON.stringify(summaryB)}`);
      assert(summaryB.checkpoints === 1, `Once candidates.jsonl is durable the checkpoint must ADVANCE. Got: ${JSON.stringify(summaryB)}`);
      assert(summaryB.deferredCandidates === 3, `All unvalidated candidates must be reported as deferred. Got: ${JSON.stringify(summaryB)}`);
      const rows = readFileSync(join(dirB, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert(rows.length === 3 && rows.every((row) => !row.memoryId), "Deferred candidates must stay persisted and unstamped (review queue).");
      assert(JSON.parse(readFileSync(join(dirB, "pipeline-state.json"), "utf8")).checkpointOffset === 1, "The checkpoint offset must persist past the extracted marker.");
      // No duplicate re-extraction: the next drain must not re-generate for the consumed marker.
      embedDelayMs = 0;
      const summaryB2 = await storeB.drainPending();
      assert(generateCalls === 1, `An advanced marker must never re-extract (got ${generateCalls} generate calls).`);
      assert(summaryB2.stopReason === "empty" && summaryB2.deferredCandidates === 0, `The follow-up drain is clean. Got: ${JSON.stringify(summaryB2)}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("drain surfaces poison failures; process_pending reports them honestly (A3-T03)", async () => {
    // A stub Ollama whose /api/generate returns a 200 with no string `response` field — the protocol
    // anomaly A3-T02 classifies as a non-retryable (poison) OllamaError. The marker advances, but the
    // extraction FAILED and must NOT be reported as healthy progress.
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ done: true })); // no string `response` → non-retryable throw
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ollamaHost = `http://127.0.0.1:${server.address().port}`;
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    const seed = async (dir) => {
      const store = new MemoryStore({
        dataDir: dir, ollamaHost, embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dir, "graphify"), hookMode: "smart", minScore: 0, drainBudget: 5
      });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/poison", harness: "codex", payload: { prompt: "do the thing" } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/poison", harness: "codex", payload: { summary: "checkpoint" } });
      return store;
    };
    try {
      // Direct: DrainSummary must carry a failure count + last error, not look like a clean drain.
      const dirA = mkdtempSync(join(tmpdir(), "self-improvement-memory-poison-"));
      const summary = await (await seed(dirA)).drainPending();
      assert(summary.failures >= 1, `A poison extraction must be counted in DrainSummary.failures. Got: ${JSON.stringify(summary)}`);
      // A poison advance is not a stop reason — the drain reached the end normally, so lastError stays
      // clear (it tracks whatever STOPPED the drain, not per-marker poison; detail is in candidate-errors).
      assert(summary.stopReason === "empty" && summary.lastError === undefined, `A poison-advanced drain that reached the end must stop "empty" with no lastError. Got: ${JSON.stringify(summary)}`);

      // MCP surface: process_pending must render the failure, distinguishing it from "nothing pending".
      const dirB = mkdtempSync(join(tmpdir(), "self-improvement-memory-poison-pp-"));
      await seed(dirB);
      const ppClient = new Client({ name: "self-improvement-memory-verify-poison", version: "0.0.0" });
      const ppTransport = new StdioClientTransport({
        command: "node",
        args: [join(root, "dist", "index.js")],
        env: { ...env, MEMORY_MANAGER_DATA_DIR: dirB, OLLAMA_HOST: ollamaHost, OLLAMA_EMBED_MODEL: "unused", OLLAMA_EXTRACT_MODEL: "test-extract", SELF_IMPROVE_MIN_SCORE: "0", SELF_IMPROVE_DRAIN_BUDGET: "5" }
      });
      try {
        await ppClient.connect(ppTransport);
        const result = await ppClient.callTool({ name: "process_pending", arguments: {} });
        const text = result.content?.[0]?.text ?? "";
        assert(/FAILED/.test(text), `process_pending must report failed extractions, not just throughput. Got: ${text}`);
      } finally {
        await ppClient.close().catch(() => {});
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("drain CLI drains a real content backlog via Ollama and exits 0; retryable outage also exits 0 (R16-S1)", async () => {
    // A stub Ollama that always succeeds with an empty candidate set: each checkpoint's extraction
    // returns cleanly (advancing + consuming one budget unit) without writing a candidate.
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ollamaHost = `http://127.0.0.1:${server.address().port}`;
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    // The stub server lives in THIS process, so the CLI must be spawned ASYNC — a sync execFileSync would
    // block the event loop and starve the stub server of requests (ETIMEDOUT).
    const { execFile } = await import("node:child_process");
    const runCli = (cliEnv) => new Promise((resolve, reject) => {
      execFile(process.execPath, [join(root, "dist", "drain.js")], { env: cliEnv, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(new Error(`${error.message}${stderr ? `\n${stderr}` : ""}`), { stdout, stderr, code: error.code }));
        else resolve({ stdout, stderr });
      });
    });
    try {
      // Part A — the CLI is the drain-it-all valve: drainAll loops rounds until empty and exits 0. Five
      // hook_stop checkpoints on distinct streams (so coalescing does not collapse them), drainBudget 2
      // → 3 rounds (2 + 2 + 1). A non-zero exit rejects the promise (error is non-null).
      const dir = mkdtempSync(join(tmpdir(), "self-improvement-memory-drain-cli-"));
      const store = new MemoryStore({
        dataDir: dir, ollamaHost, embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dir, "graphify"), hookMode: "smart", minScore: 0, drainBudget: 2
      });
      for (let n = 0; n < 5; n++) {
        await store.appendRawEvent({ event: "Stop", receivedAt: `2026-06-30T00:0${n}:00.000Z`, cwd: `/repos/cli-${n}`, harness: "codex", payload: { summary: `checkpoint ${n}` } });
      }
      const { stdout } = await runCli({ ...env, MEMORY_MANAGER_DATA_DIR: dir, OLLAMA_HOST: ollamaHost, OLLAMA_EMBED_MODEL: "unused", OLLAMA_EXTRACT_MODEL: "test-extract", SELF_IMPROVE_MIN_SCORE: "0", SELF_IMPROVE_DRAIN_BUDGET: "2" });
      assert(JSON.parse(readFileSync(join(dir, "pipeline-state.json"), "utf8")).checkpointOffset === 5, "drain CLI must drain the whole backlog in one call, budget notwithstanding.");
      assert(stdout.includes("5 checkpoint(s) advanced") && stdout.includes("5 extraction(s)"), `drain CLI must report throughput. Got: ${stdout}`);

      // Part B — a retryable Ollama outage (unreachable) must NOT break the relay loop: the CLI exits 0 so
      // the next trigger retries. A content checkpoint is held (offset does not advance) for the next drain.
      const dirB = mkdtempSync(join(tmpdir(), "self-improvement-memory-drain-cli-retry-"));
      const storeB = new MemoryStore({
        dataDir: dirB, ollamaHost: "http://127.0.0.1:1", embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dirB, "graphify"), hookMode: "smart", minScore: 0, drainBudget: 2
      });
      await storeB.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/retry", harness: "codex", payload: { prompt: "do the thing" } });
      await storeB.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/retry", harness: "codex", payload: { summary: "checkpoint" } });
      const { stdout: stdoutB } = await runCli({ ...env, MEMORY_MANAGER_DATA_DIR: dirB, OLLAMA_HOST: "http://127.0.0.1:1", OLLAMA_EMBED_MODEL: "unused", OLLAMA_EXTRACT_MODEL: "test-extract", SELF_IMPROVE_MIN_SCORE: "0", SELF_IMPROVE_DRAIN_BUDGET: "2" });
      assert(stdoutB.includes("retryable"), `A retryable outage must surface in the CLI summary (relay loop stays intact). Got: ${stdoutB}`);
      assert(JSON.parse(readFileSync(join(dirB, "pipeline-state.json"), "utf8")).checkpointOffset === 0, "A retryable drain must not advance the checkpoint offset.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("drain coalescing: a same-stream run makes one extraction whose evidence spans the merged window (R10-D2)", async () => {
    // A stub that returns exactly one candidate per generate call, so each extraction leaves a countable
    // candidate carrying the window's evidence metadata.
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [{ title: "Merged span", summary: "One extraction over the merged run", evidence: "spans the run", futureUse: "cite across slices" }] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ollamaHost = `http://127.0.0.1:${server.address().port}`;
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    const dir = mkdtempSync(join(tmpdir(), "self-improvement-memory-coalesce-span-"));
    const store = new MemoryStore({
      dataDir: dir, ollamaHost, embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
      obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
      graphifyDir: join(dir, "graphify"), hookMode: "smart", minScore: 0
    });
    try {
      // Three turns of ONE (harness, cwd) stream: a conversation event then a Stop, ×3. Coalescing must
      // extract only the newest, and its window must span from the first slice's event to the newest.
      for (const [id, n] of [["ev-a", 0], ["ev-b", 1], ["ev-c", 2]]) {
        await store.appendRawEvent({ id, event: "AssistantMessage", receivedAt: `2026-06-30T00:0${2 * n}:00.000Z`, cwd: "/repos/coalesce-span", harness: "codex", payload: { text: `turn ${n}` } });
        await store.appendRawEvent({ event: "Stop", receivedAt: `2026-06-30T00:0${2 * n + 1}:00.000Z`, cwd: "/repos/coalesce-span", harness: "codex", payload: { summary: `stop ${n}` } });
      }

      const summary = await store.drainPending();
      assert(summary.extractions === 1, `A three-Stop same-stream run must coalesce into ONE extraction. Got: ${summary.extractions}`);
      assert(summary.coalesced === 2, `The two older markers must be coalesced. Got: ${summary.coalesced}`);
      assert(summary.checkpoints === 3, `All three markers must advance in one drain. Got: ${summary.checkpoints}`);

      const candidates = readFileSync(join(dir, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert(candidates.length === 1, `Exactly one candidate (one extraction) for the coalesced run. Got: ${candidates.length}`);
      const evidence = candidates[0].evidence;
      assert(evidence.windowStart === "2026-06-30T00:00:00.000Z", `The merged window must start at the run's first slice. Got: ${evidence.windowStart}`);
      assert(evidence.windowEnd === "2026-06-30T00:05:00.000Z", `The merged window must end at the newest marker. Got: ${evidence.windowEnd}`);
      assert(evidence.eventIds.includes("ev-a") && evidence.eventIds.includes("ev-c"), "The coalesced candidate must cite evidence from across the merged span (first and last slices).");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("extraction window excludes MM-internal McpRecall/MemoryInjection events (R8-O2)", async () => {
    // MM's own bookkeeping events share the checkpoint's harness+cwd, so ONLY the O2 filter — not the
    // P8 cwd scoping — can keep them out of the extraction window. The captured generate prompt must
    // exclude both sentinels, and the candidate's evidence must reference conversation events only.
    const o2Dir = mkdtempSync(join(tmpdir(), "self-improvement-memory-o2-"));
    let lastPrompt = "";
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        if (request.url !== "/api/generate") {
          response.writeHead(404).end();
          return;
        }
        lastPrompt = String(JSON.parse(body).prompt ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [
          { title: "Prefer lifecycle hooks", summary: "The user prefers lifecycle hooks.", futureUse: "Use hooks for capture.", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "Requested hooks." }
        ] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: o2Dir, ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent",
        graphifyDir: join(o2Dir, "graphify"), hookMode: "smart", minScore: 0
      });
      // Conversation event (real evidence) + MM-internal McpRecall + MemoryInjection, all sharing the
      // checkpoint's harness+cwd, then the Stop checkpoint.
      await store.appendRawEvent({ id: "ev-conv", event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/win", harness: "codex", payload: { prompt: "Always prefer lifecycle hooks for capture" } });
      await store.appendRawEvent({ id: "ev-mcprecall", event: "McpRecall", tool: "recall", query: "MCPRECALL_SENTINEL_QUERY", receivedAt: "2026-06-30T00:00:30.000Z", cwd: "/repos/win", harness: "codex", returnedMemoryIds: [], scores: [], filters: {} });
      await store.appendRawEvent({ id: "ev-meminject", event: "MemoryInjection", injectedMemoryIds: ["mem-x"], receivedAt: "2026-06-30T00:00:45.000Z", cwd: "/repos/win", harness: "codex", contextText: "MEMINJECT_SENTINEL" });
      await store.appendRawEvent({ id: "ev-stop", event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/win", harness: "codex", payload: { summary: "checkpoint" } });
      // McpRecall/MemoryInjection must not queue checkpoints — only the Stop marker should exist.
      assert(readFileSync(join(o2Dir, "checkpoints.jsonl"), "utf8").trim().split(/\r?\n/).length === 1, "Only the Stop event may queue a checkpoint; MM-internal events must not.");

      await store.drainPending();
      assert(!lastPrompt.includes("MCPRECALL_SENTINEL_QUERY"), "The extraction window must exclude McpRecall events (R8-O2).");
      assert(!lastPrompt.includes("MEMINJECT_SENTINEL"), "The extraction window must exclude MemoryInjection events (R8-O2).");
      assert(lastPrompt.includes("prefer lifecycle hooks"), "The extraction window must still include real conversation events.");

      const candidate = JSON.parse(readFileSync(join(o2Dir, "candidates.jsonl"), "utf8").trim());
      assert(!candidate.evidence.eventIds.includes("ev-mcprecall") && !candidate.evidence.eventIds.includes("ev-meminject"), "Candidate evidence must not reference MM-internal events (R8-O2).");
      assert(JSON.stringify(candidate.evidence.eventIds) === JSON.stringify(["ev-conv", "ev-stop"]), `Candidate evidence must reference conversation events only. Got: ${JSON.stringify(candidate.evidence.eventIds)}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("five search-serving tools each emit exactly one McpRecall event (R8-O1)", async () => {
    // Each of recall/search_lessons/self_reflect/begin_turn/start_task must leave one McpRecall raw
    // event, with start_task carrying its session id — proven over the real MCP client.
    const obsDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-obs-"));
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        if (request.url === "/api/generate") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ response: JSON.stringify({ candidates: [] }) }));
          return;
        }
        response.writeHead(404).end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ollamaHost = `http://127.0.0.1:${server.address().port}`;
    // Seed one promoted memory so at least one recall returns a non-empty id set.
    const mem = {
      id: "mem-obs-1", kind: "insight", title: "Observed", summary: "observed one", content: "", context: "",
      lesson: "", action: "", evidence: "", related: [], project: "obs", harness: "codex", tags: [],
      importance: "medium", source: "agent-report", state: "promoted", usefulness: 0,
      archiveCandidate: false, archiveReason: "", occurredAt: "2026-06-30T00:00:00.000Z",
      createdAt: "2026-06-30T00:00:00.000Z", updatedAt: "2026-06-30T00:00:00.000Z",
      embeddingModel: "nomic-embed-text", embeddingVersion: "nomic-embed-text#text-v2", embeddingDim: 3, embedding: [1, 0, 0]
    };
    writeFileSync(join(obsDir, "memories.jsonl"), JSON.stringify(mem) + "\n", "utf8");
    const client = new Client({ name: "self-improvement-memory-verify-obs", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: "node",
      args: [join(root, "dist", "index.js")],
      env: { ...env, MEMORY_MANAGER_DATA_DIR: obsDir, OLLAMA_HOST: ollamaHost, OLLAMA_EMBED_MODEL: "nomic-embed-text", OLLAMA_EXTRACT_MODEL: "test-extract", SELF_IMPROVE_MIN_SCORE: "0" }
    });
    try {
      await client.connect(transport);
      await client.callTool({ name: "recall", arguments: { query: "observed", project: "obs", harness: "codex" } });
      await client.callTool({ name: "search_lessons", arguments: { query: "observed", project: "obs", harness: "codex" } });
      await client.callTool({ name: "self_reflect", arguments: { task: "observed", project: "obs", harness: "codex" } });
      await client.callTool({ name: "begin_turn", arguments: { task: "observed", project: "obs", harness: "codex" } });
      await client.callTool({ name: "start_task", arguments: { task: "observed", project: "obs", harness: "codex" } });

      // R18-T09 (P12): an oversized query is an explicit MCP validation error, not a truncate —
      // proven over the real client on search_lessons, the surface the design's P12 list missed.
      // This SDK wraps the InvalidParams error into an isError CallToolResult; accept a thrown
      // McpError too so an SDK bump doesn't silently weaken the assert. The rejected call must
      // also emit no McpRecall, so the count assert below stays at 5.
      let oversizedRejection = null;
      try {
        const result = await client.callTool({ name: "search_lessons", arguments: { query: "a".repeat(4001) } });
        if (result.isError) oversizedRejection = result.content?.[0]?.text ?? "isError";
      } catch (error) {
        oversizedRejection = String(error?.message ?? error);
      }
      assert(
        oversizedRejection && /validation|invalid/i.test(oversizedRejection),
        `search_lessons must reject a query over the shared 4000 cap with a validation error (R18-T09/P12). Got: ${oversizedRejection}`
      );

      const events = readFileSync(join(obsDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const recalls = events.filter((e) => e.event === "McpRecall");
      assert(recalls.length === 5, `The five search-serving tools must emit exactly five McpRecall events. Got: ${recalls.length}`);
      assert(JSON.stringify(recalls.map((e) => e.tool).sort()) === JSON.stringify(["begin_turn", "recall", "search_lessons", "self_reflect", "start_task"]), `Each tool must be represented once. Got: ${recalls.map((e) => e.tool)}`);
      const startTask = recalls.find((e) => e.tool === "start_task");
      assert(typeof startTask.sessionId === "string" && startTask.sessionId.length > 0, "The start_task recall log must carry its session id.");
      const recall = recalls.find((e) => e.tool === "recall");
      assert(recall.returnedMemoryIds.includes("mem-obs-1"), "The recall log must record the ids actually served.");
    } finally {
      await client.close().catch(() => {});
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
