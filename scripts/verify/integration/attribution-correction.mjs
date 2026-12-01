import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { root, sanitizedEnv } from "../../verify-lib.mjs";
import { remember } from "../../verify-fixtures.mjs";

export const expectedSteps = [
  "correction annotates top-1 record downward without overwriting content",
  "correction cannot raise memory state",
  "ambiguous correction flags tied records without changing state",
  "successful later use increases usefulness",
  "hook Stop strong-echo credits injected∩echoed on success only (H3)",
  "drain collects file echoes at window close: union, veto, mid-session wait, orphan sweep (R7-E2/E3)",
  "drain binds outcomes to injections nonce-first — no cross-credit/cross-veto across interleaved sessions (R7-E2/E3)",
  "finish_task outcome memories are candidates, never auto-promoted"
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
  const correctionServer = (newSummary, targetState = "rejected", requests = []) =>
    createServer((request, response) => {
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
        requests.push(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          response: JSON.stringify({
            isMemoryCorrection: true,
            targetQuery: "automatic memory hooks",
            targetState,
            newSummary,
            reason: "User corrected the previously stored hook preference."
          })
        }));
      });
    });

  await stepAsync("correction annotates top-1 record downward without overwriting content", async () => {
    const correctionDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-correction-"));
    const requests = [];
    const server = correctionServer("Hook preference is now unclear.", "rejected", requests);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: correctionDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(correctionDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      // Distinct scores: the hook record matches both terms (top-1), the backup record matches one.
      const { memory: hookMemory } = await store.remember({
        title: "User prefers automatic memory hooks",
        summary: "The user prefers automatic memory hooks.",
        project: "verify-project",
        harness: "codex"
      });
      // Promote the top-1 record so the correction exercises the promoted→deprecated downward path.
      await store.transitionMemory(hookMemory.id, "validated", "verify");
      await store.transitionMemory(hookMemory.id, "promoted", "verify");
      await store.remember({
        title: "Automatic backups run nightly",
        summary: "Automatic backups run nightly.",
        project: "verify-project",
        harness: "codex"
      });
      await store.appendRawEvent({
        event: "UserPromptSubmit",
        receivedAt: "2026-06-30T00:02:00.000Z",
        payload: { prompt: "아니 그 뜻이 아니야. automatic memory hooks 선호는 정정해." }
      });
      await store.drainPending(); // P6: correction scanning runs on drain, not inline.
      assert(requests.some((input) => String(input.prompt).includes("recent event context")), "Correction classification must include recent context.");
      const memories = await store.list();
      const top = memories.find((memory) => memory.title.includes("automatic memory hooks"));
      const other = memories.find((memory) => memory.title.includes("backups"));
      assert(top.state === "deprecated", "Correction must move the top-1 promoted record downward (rejected → deprecated).");
      assert(top.summary === "The user prefers automatic memory hooks.", "Correction must not overwrite summary (non-destructive).");
      assert(top.content === "The user prefers automatic memory hooks.", "Correction must not overwrite content (non-destructive).");
      assert(top.correctionNote === "Hook preference is now unclear.", "Correction must record newSummary in correctionNote.");
      assert(top.archiveReason === "corrected", "Corrected top-1 record must record the corrected archive reason.");
      assert(other.state !== "deprecated" && !other.correctionNote, "Correction blast radius must not touch lower-scored records.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("correction cannot raise memory state", async () => {
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    for (const targetState of ["promoted", "validated"]) {
      const correctionDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-correction-upward-"));
      const server = correctionServer("Do not raise this memory.", targetState);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const store = new MemoryStore({
        dataDir: correctionDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(correctionDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      try {
        const { memory } = await store.remember({
          title: "User prefers automatic memory hooks",
          summary: "The user prefers automatic memory hooks.",
          project: "verify-project",
          harness: "codex"
        });
        await store.appendRawEvent({
          event: "UserPromptSubmit",
          receivedAt: "2026-06-30T00:02:00.000Z",
          payload: { prompt: "아니 그 뜻이 아니야. automatic memory hooks 선호는 정정해." }
        });
        await store.drainPending();
        const after = (await store.list()).find((item) => item.id === memory.id);
        assert(after.state === "candidate", `Correction must not raise candidate memory to ${targetState}. Got: ${after.state}`);
        assert(after.correctionNote === "Do not raise this memory.", "Upward correction should only annotate the matched memory.");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });
  await stepAsync("ambiguous correction flags tied records without changing state", async () => {
    const correctionDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-correction-tie-"));
    const server = correctionServer("");
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: correctionDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(correctionDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      // Both records match the same two terms → tie at best score → ambiguous.
      await store.remember({
        title: "User prefers automatic memory hooks",
        summary: "The user prefers automatic memory hooks.",
        project: "verify-project",
        harness: "codex"
      });
      await store.remember({
        title: "Automatic memory hooks candidate",
        summary: "The user may prefer automatic memory hooks.",
        project: "verify-project",
        harness: "codex"
      });
      await store.appendRawEvent({
        event: "UserPromptSubmit",
        receivedAt: "2026-06-30T00:02:00.000Z",
        payload: { prompt: "아니 그 뜻이 아니야. automatic memory hooks 선호는 정정해." }
      });
      await store.drainPending(); // P6: correction scanning runs on drain, not inline.
      const related = (await store.list()).filter((memory) => memory.title.toLowerCase().includes("automatic memory hooks"));
      assert(related.length === 2, "Tie fixture should include both matching records.");
      assert(related.every((memory) => memory.state !== "deprecated"), "Ambiguous correction must change no state.");
      assert(related.every((memory) => memory.archiveCandidate === true), "Ambiguous correction must flag the tied set as archive candidates.");
      assert(related.every((memory) => memory.archiveReason === "correction-ambiguous"), "Ambiguous correction must record the ambiguous archive reason.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("successful later use increases usefulness", async () => {
    const useDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-usefulness-"));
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
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: useDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(useDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      await store.remember({
        title: "Use later evidence",
        summary: "Later successful work should reinforce useful memories.",
        project: "verify-project",
        harness: "codex",
        tags: ["usefulness"],
        state: "promoted"
      });
      const { session } = await store.startTask({ task: "Use later evidence", project: "verify-project", harness: "codex", tags: ["usefulness"] });
      await store.finishTask({ sessionId: session.id, task: "Use later evidence", outcome: "Succeeded without using recalled memory.", status: "completed", checkpoint: false });
      assert((await store.list())[0].usefulness === 0, "Recalled memories must not gain usefulness unless explicitly used.");
      await store.finishTask({
        sessionId: session.id,
        task: "Use later evidence",
        outcome: "Repeated finish must be idempotent.",
        status: "completed",
        checkpoint: false,
        learned: "This must not be recorded on a closed session.",
        usedMemoryIds: session.recalledMemoryIds
      });
      assert((await store.list())[0].usefulness === 0, "Repeated finish_task must not mutate closed sessions.");
      assert((await store.list()).length === 1, "Repeated finish_task must not create outcome memories for closed sessions.");
      const { session: secondSession } = await store.startTask({ task: "Use later evidence", project: "verify-project", harness: "codex", tags: ["usefulness"] });
      await store.finishTask({
        sessionId: secondSession.id,
        task: "Use later evidence",
        outcome: "Used the recalled memory successfully.",
        status: "completed",
        checkpoint: false,
        usedMemoryIds: secondSession.recalledMemoryIds
      });
      const [memory] = await store.list();
      assert(memory.usefulness === 1, "Successful use must increment usefulness.");
      assert(memory.lastUsedAt === undefined, "lastUsedAt is removed (A7-T07): no decay consumer, so it is not stamped.");
      assert(memory.archiveCandidate === false, "Successfully used memories should not remain archive candidates.");
      assert(memory.embeddingDim === 3, "Memory must record embedding dimensions.");
      assert(memory.embeddingVersion === "unused#text-v2", "Memory must record embedding version as model#text-shape (A4-T08 effective bump).");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await stepAsync("hook Stop strong-echo credits injected∩echoed on success only (H3)", async () => {
    // A mock Ollama that embeds anything and extracts nothing — the strong-echo credit is pure log
    // arithmetic (no LLM), so extraction returning candidates:[] just advances the Stop marker.
    const makeServer = () =>
      createServer((request, response) => {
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
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    const newStore = async (dir, port) => {
      const store = new MemoryStore({
        dataDir: dir,
        ollamaHost: `http://127.0.0.1:${port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      const promoted = async (title) =>
        (await store.remember({ title, summary: title, project: "verify-project", harness: "codex", state: "promoted" })).memory.id;
      return { store, promoted };
    };
    const usefulnessOf = async (store, id) => (await store.list()).find((memory) => memory.id === id);

    // Scenario 1: injected∩echoed credits; injected-not-echoed and echoed-not-injected credit nothing;
    // a second drain must not double-credit (at-most-once — the offset already advanced past the Stop).
    const dir1 = mkdtempSync(join(tmpdir(), "self-improvement-memory-echo-"));
    const s1 = makeServer();
    await new Promise((resolve) => s1.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(dir1, s1.address().port);
      const a = await promoted("Echo memory A");
      const b = await promoted("Echo memory B");
      const c = await promoted("Echo memory C");
      await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/alpha", harness: "codex", injectedMemoryIds: [a, b] });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { usedMemoryIds: [a, c], sessionOutcome: "success" } });
      await store.drainPending();
      assert((await usefulnessOf(store, a)).usefulness === 1, "Injected∩echoed memory must gain usefulness (H3).");
      assert((await usefulnessOf(store, a)).archiveCandidate === false, "Credited memory must clear archiveCandidate (H4).");
      assert((await usefulnessOf(store, b)).usefulness === 0, "Injected-but-unechoed memory must not be credited (H3).");
      assert((await usefulnessOf(store, c)).usefulness === 0, "Echoed-but-uninjected memory must not be credited (H3).");
      await store.drainPending();
      assert((await usefulnessOf(store, a)).usefulness === 1, "A re-drain past the advanced Stop offset must not double-credit (at-most-once).");
    } finally {
      await new Promise((resolve) => s1.close(resolve));
    }

    // Scenario 2: sessionOutcome:"error" and an absent outcome both credit nothing (never guess success).
    const dir2 = mkdtempSync(join(tmpdir(), "self-improvement-memory-echo-err-"));
    const s2 = makeServer();
    await new Promise((resolve) => s2.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(dir2, s2.address().port);
      const a = await promoted("Error-outcome memory");
      await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/alpha", harness: "codex", injectedMemoryIds: [a] });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { usedMemoryIds: [a], sessionOutcome: "error" } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:02:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { usedMemoryIds: [a] } });
      await store.drainPending();
      assert((await usefulnessOf(store, a)).usefulness === 0, "Neither an error outcome nor an absent outcome may credit (H3).");
    } finally {
      await new Promise((resolve) => s2.close(resolve));
    }

    // Scenario 3: the evidence window is Stop-to-Stop, not checkpoint-to-checkpoint — a PreCompact
    // between the injection and the Stop must not orphan the echo (checkpoint-to-checkpoint would use
    // the PreCompact as the lower bound and drop the earlier injection).
    const dir3 = mkdtempSync(join(tmpdir(), "self-improvement-memory-echo-precompact-"));
    const s3 = makeServer();
    await new Promise((resolve) => s3.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(dir3, s3.address().port);
      const a = await promoted("Stop-to-Stop memory");
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { summary: "prior stop boundary" } });
      await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", injectedMemoryIds: [a] });
      await store.appendRawEvent({ event: "PreCompact", receivedAt: "2026-06-30T00:02:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { summary: "mid-session compaction" } });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:03:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { usedMemoryIds: [a], sessionOutcome: "success" } });
      await store.drainPending();
      assert((await usefulnessOf(store, a)).usefulness === 1, "A PreCompact between injection and Stop must not orphan the echo (Stop-to-Stop window, H3).");
    } finally {
      await new Promise((resolve) => s3.close(resolve));
    }
  });
  await stepAsync("drain collects file echoes at window close: union, veto, mid-session wait, orphan sweep (R7-E2/E3)", async () => {
    // Reuse the R6 mock-Ollama shape: embed anything, extract nothing, so a Stop marker advances (the
    // file-echo credit is pure log/file arithmetic). A live drain is required because the window only
    // closes when the hook_stop marker advances past extraction.
    const makeServer = () =>
      createServer((request, response) => {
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
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    const newStore = async (dir, port, overrides = {}) => {
      const store = new MemoryStore({
        dataDir: dir,
        ollamaHost: `http://127.0.0.1:${port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(dir, "graphify"),
        hookMode: "smart",
        minScore: 0,
        echoTtlMs: 7 * 24 * 60 * 60 * 1000,
        ...overrides
      });
      const promoted = async (title) => (await store.remember({ title, summary: title, project: "verify-project", harness: "codex", state: "promoted" })).memory.id;
      return { store, promoted };
    };
    const usefulnessOf = async (store, id) => (await store.list()).find((memory) => memory.id === id).usefulness;
    // Write the injection's context + echo files the way the E1 hook would, then log the evidence event
    // that binds them to the window by nonce.
    const injectFiles = (dir, nonce, echoIds) => {
      mkdirSync(join(dir, "context"), { recursive: true });
      mkdirSync(join(dir, "echo"), { recursive: true });
      writeFileSync(join(dir, "context", `${nonce}.md`), "# Self-Improvement Context\n", "utf8");
      writeFileSync(join(dir, "echo", nonce), echoIds.map((id) => `  ${id}  `).join("\n") + "\n", "utf8");
    };
    const filesGone = (dir, nonce) => !existsSync(join(dir, "echo", nonce)) && !existsSync(join(dir, "context", `${nonce}.md`));
    const injectEvent = (store, dir, nonce, injectedMemoryIds, at) =>
      store.appendRawEvent({ event: "MemoryInjection", receivedAt: at, cwd: "/repos/alpha", harness: "codex", injectedMemoryIds, echoNonce: nonce, contextPath: join(dir, "context", `${nonce}.md`) });

    // Scenario 1: driverless file echo (Stop carries NO usedMemoryIds). injected∩echoed credits; the
    // echo+context files are deleted at window close.
    const d1 = mkdtempSync(join(tmpdir(), "self-improvement-memory-fileecho-"));
    const s1 = makeServer();
    await new Promise((resolve) => s1.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d1, s1.address().port);
      const a = await promoted("File echo A"), b = await promoted("File echo B"), c = await promoted("File echo C");
      injectFiles(d1, "n1", [a, c]); // 'a' injected+echoed → credit; 'c' echoed-not-injected → drop
      await injectEvent(store, d1, "n1", [a, b], "2026-06-30T00:00:00.000Z"); // 'b' injected-not-echoed → drop
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: {} });
      await store.drainPending();
      assert(await usefulnessOf(store, a) === 1, "Driverless file-echoed∩injected id must be credited (R7-E2).");
      assert(await usefulnessOf(store, b) === 0, "Injected-but-unechoed id must not be credited (R7-E2).");
      assert(await usefulnessOf(store, c) === 0, "Echoed-but-uninjected id must not be credited (R7-E2).");
      assert(filesGone(d1, "n1"), "Echo+context files must be deleted after credit (R7-E2).");
      await store.drainPending();
      assert(await usefulnessOf(store, a) === 1, "A re-drain past the advanced Stop must not double-credit (at-most-once).");
    } finally {
      await new Promise((resolve) => s1.close(resolve));
    }

    // Scenario 2: both channels in one window credit once — file echo (b) ∪ Stop-payload echo (a).
    const d2 = mkdtempSync(join(tmpdir(), "self-improvement-memory-fileecho-union-"));
    const s2 = makeServer();
    await new Promise((resolve) => s2.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d2, s2.address().port);
      const a = await promoted("Union A"), b = await promoted("Union B");
      injectFiles(d2, "n2", [b]);
      await injectEvent(store, d2, "n2", [a, b], "2026-06-30T00:00:00.000Z");
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { usedMemoryIds: [a], sessionOutcome: "success" } });
      await store.drainPending();
      assert(await usefulnessOf(store, a) === 1 && await usefulnessOf(store, b) === 1, "Both echo channels must credit their injected ids once each (R7-E2).");
      assert(filesGone(d2, "n2"), "Union window's echo+context files must be deleted after credit (R7-E2).");
    } finally {
      await new Promise((resolve) => s2.close(resolve));
    }

    // Scenario 3: sessionOutcome:"error" vetoes the whole window — credit nothing, delete the echo+context
    // files uncredited, log the veto.
    const d3 = mkdtempSync(join(tmpdir(), "self-improvement-memory-fileecho-veto-"));
    const s3 = makeServer();
    await new Promise((resolve) => s3.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d3, s3.address().port);
      const a = await promoted("Veto A");
      injectFiles(d3, "n3", [a]);
      await injectEvent(store, d3, "n3", [a], "2026-06-30T00:00:00.000Z");
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: { usedMemoryIds: [a], sessionOutcome: "error" } });
      await store.drainPending();
      assert(await usefulnessOf(store, a) === 0, "A corroborated error must credit nothing, even for an honest file echo (R7-E3).");
      assert(filesGone(d3, "n3"), "An error-vetoed window's echo+context files must be deleted uncredited (R7-E3).");
      assert(readFileSync(join(d3, "candidate-errors.jsonl"), "utf8").includes('"echo-veto"'), "A veto must be logged to candidate-errors.jsonl (R7-E3).");
    } finally {
      await new Promise((resolve) => s3.close(resolve));
    }

    // Scenario 4: a mid-session echo is NOT consumed before its window's hook_stop advances — no Stop yet,
    // so the file waits (session may still be running).
    const d4 = mkdtempSync(join(tmpdir(), "self-improvement-memory-fileecho-midsession-"));
    const s4 = makeServer();
    await new Promise((resolve) => s4.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d4, s4.address().port);
      const a = await promoted("Mid-session A");
      injectFiles(d4, "n4", [a]);
      await injectEvent(store, d4, "n4", [a], "2026-06-30T00:00:00.000Z");
      await store.drainPending(); // no hook_stop → window not closed
      assert(await usefulnessOf(store, a) === 0, "A mid-session echo must not be credited before its window's hook_stop (R7-E2).");
      assert(!filesGone(d4, "n4"), "A mid-session echo file must be left in place until its window closes (R7-E2).");
    } finally {
      await new Promise((resolve) => s4.close(resolve));
    }

    // Scenario 5: orphan TTL sweeps BOTH directories. Files older than the TTL (no injection / no closing
    // Stop) are deleted on drain and logged.
    const d5 = mkdtempSync(join(tmpdir(), "self-improvement-memory-fileecho-orphan-"));
    const s5 = makeServer();
    await new Promise((resolve) => s5.listen(0, "127.0.0.1", resolve));
    try {
      const { store } = await newStore(d5, s5.address().port, { echoTtlMs: 0 });
      mkdirSync(join(d5, "context"), { recursive: true });
      mkdirSync(join(d5, "echo"), { recursive: true });
      const ctx = join(d5, "context", "orphan.md"), ech = join(d5, "echo", "orphan");
      writeFileSync(ctx, "stale context\n", "utf8");
      writeFileSync(ech, "stale-id\n", "utf8");
      const past = new Date("2020-01-01T00:00:00.000Z");
      utimesSync(ctx, past, past);
      utimesSync(ech, past, past);
      await store.drainPending();
      assert(!existsSync(ctx) && !existsSync(ech), "Orphan/expired files in BOTH context/ and echo/ must be swept (R7-E2).");
      const errors = readFileSync(join(d5, "candidate-errors.jsonl"), "utf8");
      assert(errors.includes('"context/orphan.md"') && errors.includes('"echo/orphan"'), "Each swept file must be logged to candidate-errors.jsonl (R7-E2).");
    } finally {
      await new Promise((resolve) => s5.close(resolve));
    }

    // Scenario 6: a malicious/stale MemoryInjection contextPath must not steer deletion outside dataDir.
    const d6 = mkdtempSync(join(tmpdir(), "self-improvement-memory-fileecho-path-"));
    const outside = mkdtempSync(join(tmpdir(), "self-improvement-memory-outside-"));
    const s6 = makeServer();
    await new Promise((resolve) => s6.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d6, s6.address().port);
      const a = await promoted("Path sanitize A");
      const outsideContext = join(outside, "do-not-delete.md");
      writeFileSync(outsideContext, "must survive\n", "utf8");
      injectFiles(d6, "n6", [a]);
      await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/alpha", harness: "codex", injectedMemoryIds: [a], echoNonce: "n6", contextPath: outsideContext });
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/alpha", harness: "codex", payload: {} });
      await store.drainPending();
      assert(await usefulnessOf(store, a) === 1, "Setup: the echo should still credit normally.");
      assert(existsSync(outsideContext), "discardEchoFiles must not delete event-supplied paths outside dataDir.");
      assert(filesGone(d6, "n6"), "discardEchoFiles must derive its own context path from dataDir and nonce.");
    } finally {
      await new Promise((resolve) => s6.close(resolve));
    }
  });

  await stepAsync("drain binds outcomes to injections nonce-first — no cross-credit/cross-veto across interleaved sessions (R7-E2/E3)", async () => {
    // Two (or more) sessions interleaved on the SAME harness+cwd. The Stop-to-Stop temporal window
    // (rung 3) cannot tell them apart — session A's window would swallow session B's injections/echoes.
    // The nonce-first ladder binds each Stop to its own injections by explicit key: rung 1 = the
    // driver-echoed recallPointer (opaque bytes, MM extracts the nonce), rung 2 = a shared harness
    // session id stamped on the MemoryInjection evidence. Each session must credit/veto only its own set.
    const makeServer = () =>
      createServer((request, response) => {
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
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    const newStore = async (dir, port) => {
      const store = new MemoryStore({
        dataDir: dir, ollamaHost: `http://127.0.0.1:${port}`, embedModel: "unused", extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures", repoMemoryFolder: ".memory/agent", graphifyDir: join(dir, "graphify"),
        hookMode: "smart", minScore: 0, echoTtlMs: 7 * 24 * 60 * 60 * 1000
      });
      const promoted = async (title) => (await store.remember({ title, summary: title, project: "verify-project", harness: "codex", state: "promoted" })).memory.id;
      return { store, promoted };
    };
    const usefulnessOf = async (store, id) => (await store.list()).find((memory) => memory.id === id).usefulness;
    const cwd = "/repos/alpha";
    const writeEcho = (dir, nonce, ids) => {
      mkdirSync(join(dir, "context"), { recursive: true });
      mkdirSync(join(dir, "echo"), { recursive: true });
      writeFileSync(join(dir, "context", `${nonce}.md`), "# Self-Improvement Context\n", "utf8");
      writeFileSync(join(dir, "echo", nonce), ids.join("\n") + "\n", "utf8");
    };
    const echoPresent = (dir, nonce) => existsSync(join(dir, "echo", nonce));
    const ctxPresent = (dir, nonce) => existsSync(join(dir, "context", `${nonce}.md`));
    const inject = (store, dir, nonce, injectedMemoryIds, at, sessionId) =>
      store.appendRawEvent({ event: "MemoryInjection", receivedAt: at, cwd, harness: "codex", injectedMemoryIds, echoNonce: nonce, contextPath: join(dir, "context", `${nonce}.md`), sessionId });
    const pointerFor = (dir, nonce) => `Memory context: ${join(dir, "context", `${nonce}.md`)} — read it before working.`;

    // Scenario 1: rung 1 (recallPointer). Sessions A and B interleaved. Each Stop echoes back its own
    // injected pointer verbatim; MM extracts the nonce. A's Stop must credit only mA and consume only na,
    // leaving B's nb echo untouched — no cross-credit, no cross-consume.
    const d1 = mkdtempSync(join(tmpdir(), "self-improvement-memory-nonce-ptr-"));
    const s1 = makeServer();
    await new Promise((resolve) => s1.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d1, s1.address().port);
      const mA = await promoted("A"), mX = await promoted("X"), mB = await promoted("B");
      writeEcho(d1, "aaaaaaaa", [mA]);       // A echoes mA (injected → credit)
      writeEcho(d1, "bbbbbbbb", [mB, mA]);   // B echoes mB (injected) + mA (NOT in B's evidence → must drop)
      await inject(store, d1, "aaaaaaaa", [mA, mX], "2026-06-30T00:00:00.000Z", "sessA");
      await inject(store, d1, "bbbbbbbb", [mB], "2026-06-30T00:00:10.000Z", "sessB");   // interleaved
      // Stop A first (bound to na by its own pointer only).
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:20.000Z", cwd, harness: "codex", payload: { recallPointer: pointerFor(d1, "aaaaaaaa") } });
      await store.drainPending();
      assert(await usefulnessOf(store, mA) === 1, "Session A's Stop must credit its own echoed∩injected id (rung 1).");
      assert(await usefulnessOf(store, mX) === 0, "Injected-but-unechoed id must not be credited.");
      assert(await usefulnessOf(store, mB) === 0, "Session A's Stop must NOT credit session B's memory (no cross-credit).");
      assert(!echoPresent(d1, "aaaaaaaa") && !ctxPresent(d1, "aaaaaaaa"), "Session A's files must be consumed by its own Stop.");
      assert(echoPresent(d1, "bbbbbbbb"), "Session B's echo must NOT be consumed by session A's Stop (no cross-consume).");
      // Now Stop B, bound to nb.
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:30.000Z", cwd, harness: "codex", payload: { recallPointer: pointerFor(d1, "bbbbbbbb") } });
      await store.drainPending();
      assert(await usefulnessOf(store, mB) === 1, "Session B's Stop must credit its own echoed∩injected id (rung 1).");
      assert(await usefulnessOf(store, mA) === 1, "mA must stay at 1 — B echoed it but it is not in B's evidence (intersection).");
      assert(!echoPresent(d1, "bbbbbbbb") && !ctxPresent(d1, "bbbbbbbb"), "Session B's files must be consumed by its own Stop.");
    } finally {
      await new Promise((resolve) => s1.close(resolve));
    }

    // Scenario 2: rung 2 (shared harness session id, no recallPointer). Injections carry sessionId; the
    // Stop carries the same session_id. Each Stop resolves only its own injections.
    const d2 = mkdtempSync(join(tmpdir(), "self-improvement-memory-nonce-sid-"));
    const s2 = makeServer();
    await new Promise((resolve) => s2.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d2, s2.address().port);
      const mF = await promoted("F"), mG = await promoted("G");
      writeEcho(d2, "nf", [mF]);
      writeEcho(d2, "ng", [mG]);
      await inject(store, d2, "nf", [mF], "2026-06-30T00:00:00.000Z", "sessF");
      await inject(store, d2, "ng", [mG], "2026-06-30T00:00:10.000Z", "sessG");
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:20.000Z", cwd, harness: "codex", payload: { session_id: "sessF" } });
      await store.drainPending();
      assert(await usefulnessOf(store, mF) === 1, "A Stop must resolve its injections by shared session_id (rung 2).");
      assert(await usefulnessOf(store, mG) === 0, "A Stop must NOT credit another session's id-bound injection (no cross-credit).");
      assert(echoPresent(d2, "ng"), "Another session's echo must survive an id-bound Stop.");
    } finally {
      await new Promise((resolve) => s2.close(resolve));
    }

    // Scenario 3: cross-veto isolation. Stop D carries sessionOutcome:"error" + its own pointer → vetoes
    // only nd; session E's ne echo is untouched and credits normally on its own Stop.
    const d3 = mkdtempSync(join(tmpdir(), "self-improvement-memory-nonce-veto-"));
    const s3 = makeServer();
    await new Promise((resolve) => s3.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d3, s3.address().port);
      const mD = await promoted("D"), mE = await promoted("E");
      writeEcho(d3, "dddddddd", [mD]);
      writeEcho(d3, "eeeeeeee", [mE]);
      await inject(store, d3, "dddddddd", [mD], "2026-06-30T00:00:00.000Z", "sessD");
      await inject(store, d3, "eeeeeeee", [mE], "2026-06-30T00:00:10.000Z", "sessE");
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:20.000Z", cwd, harness: "codex", payload: { recallPointer: pointerFor(d3, "dddddddd"), sessionOutcome: "error" } });
      await store.drainPending();
      assert(await usefulnessOf(store, mD) === 0, "An error-vetoed session credits nothing.");
      assert(!echoPresent(d3, "dddddddd"), "The vetoed session's echo must be deleted uncredited.");
      assert(echoPresent(d3, "eeeeeeee"), "A parallel session's echo must survive another session's veto (no cross-veto).");
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:30.000Z", cwd, harness: "codex", payload: { recallPointer: pointerFor(d3, "eeeeeeee") } });
      await store.drainPending();
      assert(await usefulnessOf(store, mE) === 1, "The un-vetoed parallel session must credit normally on its own Stop.");
    } finally {
      await new Promise((resolve) => s3.close(resolve));
    }

    // Scenario 4: multi-Stop harness. A Stop resolves a nonce whose echo file is not written yet → it is
    // left pending (not consumed, not invalidated); a later Stop after the worker echoes credits it.
    const d4 = mkdtempSync(join(tmpdir(), "self-improvement-memory-nonce-pending-"));
    const s4 = makeServer();
    await new Promise((resolve) => s4.listen(0, "127.0.0.1", resolve));
    try {
      const { store, promoted } = await newStore(d4, s4.address().port);
      const mH = await promoted("H");
      mkdirSync(join(d4, "context"), { recursive: true });
      writeFileSync(join(d4, "context", "nh.md"), "# Self-Improvement Context\n", "utf8"); // context written by hook, echo not yet
      await inject(store, d4, "nh", [mH], "2026-06-30T00:00:00.000Z", "sessH");
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:10.000Z", cwd, harness: "codex", payload: { session_id: "sessH" } });
      await store.drainPending();
      assert(await usefulnessOf(store, mH) === 0, "A resolved nonce with no echo file yet must not be credited (multi-Stop).");
      assert(ctxPresent(d4, "nh"), "A resolved-but-unechoed nonce's context file must be left in place (multi-Stop).");
      mkdirSync(join(d4, "echo"), { recursive: true });
      writeFileSync(join(d4, "echo", "nh"), `${mH}\n`, "utf8"); // worker echoes after the first Stop
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:20.000Z", cwd, harness: "codex", payload: { session_id: "sessH" } });
      await store.drainPending();
      assert(await usefulnessOf(store, mH) === 1, "A later Stop after the worker echoes must credit the pending nonce (multi-Stop).");
      assert(!echoPresent(d4, "nh") && !ctxPresent(d4, "nh"), "The pending nonce's files must be consumed once its echo lands.");
      // R19-T03: GC'd (consumed-and-deleted) files must not be re-consumable. The MemoryInjection
      // evidence still sits in the event log, so yet another Stop of the same session re-resolves the
      // nonce — but the file-existence consumption token is gone (readEchoFile ENOENT → null → pending
      // skip), so usefulness must stay at 1 and no second usage label may land for the nonce.
      await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:00:30.000Z", cwd, harness: "codex", payload: { session_id: "sessH" } });
      await store.drainPending();
      assert(await usefulnessOf(store, mH) === 1, "Re-resolving a consumed (GC'd) nonce must not double-credit (R19-T03).");
      const labelLines = readFileSync(join(d4, "usage-labels.jsonl"), "utf8").split(/\r?\n/).filter((line) => line.includes('"nonce":"nh"'));
      assert(labelLines.length === 1, `A consumed nonce must keep exactly one durable usage label after re-resolution; got ${labelLines.length} (R19-T03).`);
      assert(!echoPresent(d4, "nh") && !ctxPresent(d4, "nh"), "A GC'd nonce's files must stay gone after re-resolution (R19-T03).");
    } finally {
      await new Promise((resolve) => s4.close(resolve));
    }
  });

  await stepAsync("finish_task outcome memories are candidates, never auto-promoted", async () => {
    const finishDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-finish-"));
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
    try {
      const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
      const store = new MemoryStore({
        dataDir: finishDir,
        ollamaHost: `http://127.0.0.1:${server.address().port}`,
        embedModel: "unused",
        extractModel: "test-extract", extractCtx: 8192,
        obsidianFolder: "Self Improvement/Failures",
        repoMemoryFolder: ".memory/agent",
        graphifyDir: join(finishDir, "graphify"),
        hookMode: "smart",
        minScore: 0
      });
      const { session } = await store.startTask({ task: "Finish state clamp", project: "verify-project", harness: "codex", tags: ["clamp"] });
      const { memory } = await store.finishTask({
        sessionId: session.id,
        task: "Finish state clamp",
        outcome: "Completed successfully.",
        status: "completed",
        learned: "Outcome memories must not skip the promotion gate.",
        checkpoint: false
      });
      assert(memory?.state === "candidate", "Completed finish_task outcome memory must be a candidate, not auto-promoted.");
      const failStart = await store.startTask({ task: "Finish failure clamp", project: "verify-project", harness: "codex", tags: ["clamp"] });
      const { memory: failMemory } = await store.finishTask({
        sessionId: failStart.session.id,
        task: "Finish failure clamp",
        outcome: "Failed hard.",
        status: "failed",
        learned: "Failures are candidates too.",
        checkpoint: false
      });
      assert(failMemory?.state === "candidate", "Failed finish_task outcome memory must be a candidate.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
