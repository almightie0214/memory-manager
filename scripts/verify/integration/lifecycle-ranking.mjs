import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { root, sanitizedEnv } from "../../verify-lib.mjs";
import { remember } from "../../verify-fixtures.mjs";

export const expectedSteps = [
  "a candidate's evidence stays resolvable after event rotation (C4)",
  "weak evidence and conflicts remain candidates",
  "embeddingVersion mismatch excludes a memory from the conflict gate (A4-T08)",
  "accept_candidate rescues a gate-failed candidate to validated (C1-C3)",
  "search filters by minScore then ranks by score × boost (Q1)",
  "conflict gate detects rephrased contradictions by embedding similarity (Q5)",
  "weak extracted contradictions do not mark existing memories (A1-T04)"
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

  await stepAsync("a candidate's evidence stays resolvable after event rotation (C4)", async () => {
    const rotateDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-rotate-"));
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
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [{ title: "Prefer lifecycle hooks", summary: "The user prefers lifecycle hooks.", futureUse: "Use hooks for capture.", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "Requested hooks." }] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: rotateDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(rotateDir, "graphify"),
        hookMode: "smart",
        minScore: 0,
        eventLogCap: 2 // tiny cap so the evidence window rotates on the next drain
      });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { prompt: "Always prefer lifecycle hooks" } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { summary: "checkpoint" } });
      await store.drainPending();
      const candidate = JSON.parse(readFileSync(join(rotateDir, "candidates.jsonl"), "utf8").trim());
      assert(candidate.evidence.eventIds.length === 2, "Setup: the extracted candidate must reference its window event ids.");

      // Push the log past the cap with plain prompts so the evidence events rotate into the archive.
      for (let i = 0; i < 3; i++) {
        await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: `2026-06-30T00:1${i}:00.000Z`, cwd: "/repos/alpha", harness: "codex", payload: { prompt: "plain prompt with no hint" } });
      }
      await store.drainPending();
      assert(existsSync(join(rotateDir, "hook-events.archive.jsonl")), "Events past the cap must rotate into the archive (C4).");

      // The candidate's evidence ids must still resolve — the event ids from the archive, the
      // checkpoint id from the still-live checkpoints log.
      const resolved = await store.resolveEvidence(candidate);
      assert(resolved.events.length === candidate.evidence.eventIds.length, "Every evidence event id must resolve across rotation (C4).");
      assert(resolved.checkpoint && resolved.checkpoint.id === candidate.evidence.checkpointId, "The evidence checkpoint id must resolve across rotation (C4).");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("weak evidence and conflicts remain candidates", async () => {
    const extractDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-candidate-"));
    let call = 0;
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
        const candidates =
          call++ === 0
            ? [
                {
                  title: "Prefer lifecycle hooks",
                  summary: "The user may prefer lifecycle hooks.",
                  futureUse: "Maybe consider this later.",
                  stability: "medium",
                  confidence: "low",
                  specificity: "general",
                  ephemeral: false,
                  evidence: "Maybe hooks."
                }
              ]
            : [
                {
                  title: "Existing rule",
                  summary: "Contradicts the existing memory.",
                  futureUse: "Use this when applying rules.",
                  stability: "high",
                  confidence: "high",
                  specificity: "specific",
                  ephemeral: false,
                  evidence: "User changed the rule."
                }
              ];
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: extractDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(extractDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      // A2-T05: seed a vetted (validated) memory. The conflict gate now only fires against
      // validated/promoted rows — an unvetted candidate-state row must NOT block a new candidate — so
      // this "existing memory" carries the state a real stored memory would.
      await store.remember({
        title: "Existing rule",
        summary: "Keep the existing memory.",
        content: "Keep the existing memory.",
        evidence: "Earlier stable evidence.",
        project: "verify-project",
        harness: "codex",
        state: "validated"
      });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", payload: { prompt: "Maybe hooks." } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", payload: { summary: "checkpoint" } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:02:00.000Z", payload: { summary: "conflict checkpoint" } });
      await store.drainPending(); // P6: derivation runs on drain, not inline.
      const candidates = readFileSync(join(extractDir, "candidates.jsonl"), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      assert(candidates.every((candidate) => candidate.state === "candidate"), "Weak or conflicting candidates must remain candidates.");
      assert((await store.listCandidates({ state: "candidate" })).length === 2, "Candidate records must be inspectable without UI.");
      const memories = readFileSync(join(extractDir, "memories.jsonl"), "utf8");
      assert(!memories.includes("The user may prefer lifecycle hooks."), "Weak candidates must not create durable memories.");
      assert(!memories.includes("Contradicts the existing memory."), "Conflicting candidates must not create durable memories.");
      const [existing] = JSON.parse(`[${memories.trim().split(/\r?\n/).join(",")}]`);
      assert(existing.archiveCandidate === true, "Contradicted memories must become archive candidates.");
      assert(existing.archiveReason === "contradicted", "Contradiction archive reason must be recorded.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("embeddingVersion mismatch excludes a memory from the conflict gate (A4-T08)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "self-improvement-memory-embver-"));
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
          response.end(JSON.stringify({ response: JSON.stringify({ candidates: [
            { title: "New rule", summary: "A freshly asserted rule.", futureUse: "Apply when unsure.", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "New evidence." }
          ] }) }));
          return;
        }
        response.writeHead(404).end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: dir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "nomic-embed-text",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      // Two validated memories, both cosine 1.0 to the candidate ([1,0,0]) with a different summary — the
      // only difference is embeddingVersion. The current-shape row must be caught by the conflict gate;
      // the legacy-shape row (bare-model version) must be excluded from it.
      const base = {
        kind: "insight", content: "", context: "", lesson: "", action: "", evidence: "", related: [],
        project: "p", harness: "codex", tags: [], importance: "medium", source: "agent-report",
        state: "validated", usefulness: 0, archiveCandidate: false, archiveReason: "",
        occurredAt: "2026-06-30T00:00:00.000Z", createdAt: "2026-06-30T00:00:00.000Z", updatedAt: "2026-06-30T00:00:00.000Z",
        embeddingModel: "nomic-embed-text", embeddingDim: 3, embedding: [1, 0, 0]
      };
      const current = { ...base, id: "cur", title: "Current", summary: "Current shape rule.", embeddingVersion: "nomic-embed-text#text-v2" };
      const legacy = { ...base, id: "leg", title: "Legacy", summary: "Legacy shape rule.", embeddingVersion: "nomic-embed-text" };
      writeFileSync(join(dir, "memories.jsonl"), [current, legacy].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");

      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/x", harness: "codex", payload: { prompt: "hint" } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/x", harness: "codex", payload: { summary: "checkpoint" } });
      await store.drainPending();

      const rows = readFileSync(join(dir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      const cur = rows.find((m) => m.id === "cur");
      const leg = rows.find((m) => m.id === "leg");
      assert(cur.archiveCandidate === true && cur.archiveReason === "contradicted", "The current-shape memory must be caught by the conflict gate.");
      assert(leg.archiveCandidate === false, "The legacy-shape memory must be excluded from the conflict gate (embeddingVersion mismatch).");
      // The candidate conflicted with the current-shape row, so it is not validated into a new memory.
      assert(!rows.some((m) => m.summary === "A freshly asserted rule."), "A candidate conflicting with a current-shape memory must not create a durable memory.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("accept_candidate rescues a gate-failed candidate to validated (C1-C3)", async () => {
    const rescueDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-rescue-"));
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
        // A weak candidate (confidence low) fails the extraction gate → stays `candidate`, no memoryId.
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ response: JSON.stringify({ candidates: [
          { title: "Weak but worth keeping", summary: "A borderline lesson.", futureUse: "Recall when unsure.", stability: "medium", confidence: "low", specificity: "general", ephemeral: false, evidence: "Some hint." }
        ] }) }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: rescueDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(rescueDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/rescue", harness: "codex", payload: { prompt: "Some hint." } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/rescue", harness: "codex", payload: { summary: "checkpoint" } });
      await store.drainPending();

      const gateFailed = await store.listCandidates({ state: "candidate" });
      assert(gateFailed.length === 1 && !gateFailed[0].memoryId, "A weak candidate must stay a gate-failed candidate with no memoryId (C1).");
      const candidateId = gateFailed[0].id;

      // C2: accept the gate-failed candidate → validated memory + locked candidate rewrite.
      const { candidate, memory } = await store.acceptCandidate(candidateId, "manually reviewed as durable");
      assert(memory && memory.state === "validated", "accept_candidate must create a validated memory (C2).");
      assert(candidate.state === "validated" && candidate.memoryId === memory.id, "accept_candidate return must carry the linked memoryId (C2).");

      // The persisted candidate record is rewritten in place (not appended) with state + memoryId.
      const rows = readFileSync(join(rescueDir, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert(rows.length === 1, "accept_candidate must rewrite the candidate in place, not append a duplicate.");
      assert(rows[0].id === candidateId && rows[0].state === "validated" && rows[0].memoryId === memory.id, "Persisted candidate must carry state=validated + memoryId (C2 atomic rewrite).");
      const stored = readFileSync(join(rescueDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert(stored.some((m) => m.id === memory.id && m.state === "validated"), "The rescued memory must be persisted as validated.");

      // Idempotent: a second accept of the now-backed candidate creates no duplicate memory.
      const second = await store.acceptCandidate(candidateId, "again");
      assert(!second.memory && second.candidate.memoryId === memory.id, "Re-accepting a memory-backed candidate must not create a duplicate memory (C2).");
      assert(readFileSync(join(rescueDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).length === 1, "Re-accept must not append a second memory.");

      // Acceptance path: the rescued memory can then be promoted into recall eligibility.
      const { memory: promoted } = await store.transitionMemory(memory.id, "promoted", "reviewed");
      assert(promoted && promoted.state === "promoted", "A rescued validated memory must be promotable (acceptance).");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("search filters by minScore then ranks by score × boost (Q1)", async () => {
    const searchDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-search-"));
    // Only the query is embedded live; stored memories carry fixed embeddings so cosines are exact.
    const server = createServer((request, response) => {
      request.on("data", () => {});
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] })); // query vector
          return;
        }
        response.writeHead(404).end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: searchDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "nomic-embed-text",
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(searchDir, "graphify"),
        hookMode: "smart",
        minScore: 0.25
      });
      const mem = (over) => ({
        id: "x", kind: "insight", title: "t", summary: "s", content: "", context: "",
        lesson: "", action: "", evidence: "", related: [], project: "p", harness: "h", tags: [],
        importance: "medium", source: "agent-report", state: "promoted", usefulness: 0,
        archiveCandidate: false, archiveReason: "", occurredAt: "2026-06-30T00:00:00.000Z",
        createdAt: "2026-06-30T00:00:00.000Z", updatedAt: "2026-06-30T00:00:00.000Z",
        embeddingModel: "nomic-embed-text", embeddingVersion: "nomic-embed-text#text-v2", embeddingDim: 3,
        ...over
      });
      // cosines to query [1,0,0]: lo=1.0, hi=0.95, arch=1.0, far=0.
      const lo = mem({ id: "lo", importance: "medium", embedding: [1, 0, 0] });
      const hi = mem({ id: "hi", importance: "high", embedding: [0.95, 0.31224989992, 0] });
      const arch = mem({ id: "arch", importance: "medium", archiveCandidate: true, embedding: [1, 0, 0] });
      const far = mem({ id: "far", importance: "critical", embedding: [0, 1, 0] });
      writeFileSync(join(searchDir, "memories.jsonl"), [lo, hi, arch, far].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");

      const results = await store.search("query", { limit: 10 });
      // far scores 0 < minScore 0.25 → filtered out, even though its importance is the highest.
      assert(results.every((r) => r.memory.id !== "far"), "minScore must drop sub-threshold hits regardless of importance (Q1).");
      assert(results.length === 3, `minScore must keep exactly the three above-threshold memories. Got: ${results.length}`);
      // hi (0.95 × 1.1 = 1.045) overtakes lo (1.0 × 1.0) — the boost reorders within the relevant set.
      assert(results[0].memory.id === "hi", `score × boost must let importance overtake a higher raw cosine. Order: ${results.map((r) => r.memory.id)}`);
      // arch (1.0 × 0.5 = 0.5) sinks below lo despite equal cosine — the archive penalty is real (Q1).
      assert(results[results.length - 1].memory.id === "arch", "archiveCandidate penalty must sink an archived memory (Q1).");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("conflict gate detects rephrased contradictions by embedding similarity (Q5)", async () => {
    const conflictDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-q5-"));
    // embed keys off the input text: anything containing "farkey" is orthogonal ([0,1,0]); everything
    // else is [1,0,0]. So the existing memory and the contradicting candidate share [1,0,0] (cosine 1)
    // despite different titles, while the independent candidate ("farkey") sits at cosine 0.
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        if (request.url === "/api/embed") {
          const input = String(JSON.parse(body).input ?? "");
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [input.includes("farkey") ? [0, 1, 0] : [1, 0, 0]] }));
          return;
        }
        if (request.url === "/api/generate") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ response: JSON.stringify({ candidates: [
            { title: "Beta note", summary: "The rule is the opposite of before.", futureUse: "Apply when the rule comes up.", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "User asserted the opposite." },
            { title: "Gamma insight", summary: "Independent farkey insight.", futureUse: "Use for the farkey workflow.", stability: "high", confidence: "high", specificity: "specific", ephemeral: false, evidence: "farkey evidence." }
          ] }) }));
          return;
        }
        response.writeHead(404).end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: conflictDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "nomic-embed-text",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(conflictDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      // Existing memory has a DIFFERENT title from the contradicting candidate — the old exact-title
      // gate would never flag it; embedding similarity does.
      await store.remember({ title: "Alpha rule", summary: "The rule holds as originally stated.", content: "original", evidence: "earlier evidence", project: "gamma", harness: "codex", state: "promoted" });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/gamma", harness: "codex", payload: { prompt: "Actually the rule is the opposite." } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/gamma", harness: "codex", payload: { summary: "checkpoint" } });
      await store.drainPending();

      const candidates = readFileSync(join(conflictDir, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      const beta = candidates.find((c) => c.title === "Beta note");
      const gamma = candidates.find((c) => c.title === "Gamma insight");
      assert(beta && beta.state === "candidate", "A rephrased contradiction (high cosine, different summary) must be blocked from validation (Q5).");
      assert(gamma && gamma.state === "validated", "A semantically-distant candidate (cosine below 0.85) must still validate (Q5).");

      const memories = JSON.parse(`[${readFileSync(join(conflictDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).join(",")}]`);
      const existing = memories.find((m) => m.title === "Alpha rule");
      assert(existing.archiveCandidate === true && existing.archiveReason === "contradicted", "The contradicted memory must be marked an archive candidate (Q5).");
      assert(memories.some((m) => m.title === "Gamma insight"), "The non-conflicting candidate must create a durable memory (Q5).");
      assert(!memories.some((m) => m.title === "Beta note"), "The conflicting candidate must not create a durable memory (Q5).");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("weak extracted contradictions do not mark existing memories (A1-T04)", async () => {
    const conflictDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-weak-conflict-"));
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        if (request.url === "/api/embed") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
          return;
        }
        if (request.url === "/api/generate") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ response: JSON.stringify({ candidates: [
            { title: "Weak opposite", summary: "The rule is the opposite of before.", futureUse: "Apply when the rule comes up.", stability: "high", confidence: "low", specificity: "specific", ephemeral: false, evidence: "User asserted the opposite." }
          ] }) }));
          return;
        }
        response.writeHead(404).end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: conflictDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "nomic-embed-text",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(conflictDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      await store.remember({ title: "Alpha rule", summary: "The rule holds as originally stated.", content: "original", evidence: "earlier evidence", project: "gamma", harness: "codex", state: "promoted" });
      await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/gamma", harness: "codex", payload: { prompt: "Actually the rule is the opposite." } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/gamma", harness: "codex", payload: { summary: "checkpoint" } });
      await store.drainPending();

      const memories = JSON.parse(`[${readFileSync(join(conflictDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).join(",")}]`);
      const existing = memories.find((m) => m.title === "Alpha rule");
      assert(existing.archiveCandidate === false, "A confidence-gated candidate must not mark an existing memory as contradicted.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
