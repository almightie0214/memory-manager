// verify:offline — the fast gate (B9). Build + deterministic store/config/text/graph checks with
// NO Ollama dependency (no live daemon, no mock http server). `verify` stays the integration gate;
// this is the subset a pure store/config/text/graph change can run first. Every op used here
// (loadConfig, pure text/math/graph fns, store.appendRawEvent(success)/list/transitionMemory)
// avoids embedText/generateJson, so no Ollama is reached.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, makeStore, root, sanitizedEnv } from "../../verify-lib.mjs";

export const expectedSteps = [
  "prompt hook fails open when recall is unavailable (P3)",
  "prompt hook exits within budget when Ollama accepts and hangs (P3)",
  "prompt hook exits within budget when a live fresh .write.lock is held (T3)",
  "hook off mode records nothing before reading stdin (A1-T03)",
  "hook top-level failures fail open (A1-T03)",
  "recall injection builds the pull context file, pointer, and echoNonce evidence (R7-E1)",
  "recallPointer nonce extraction: match-all, opaque, separator-agnostic (R7-E2)",
  "recall emit is fail-open: write first, pointer only on success, no dangling pointer (R7-E1)",
  "checkpoint detector trusts only user-authored text for design decisions (P7)",
  "checkpoint detector suppresses relay bookkeeping Stops at the source",
  "recall query unwraps a sanitized {truncated, preview} prompt (F4)",
  "drain persists offsets atomically and holds retryable failures for retry (P6)",
  "relay bookkeeping Stops are suppressed at creation; drain still skips any legacy one (A2-T03)",
  "real harness payload fixtures keep user prompts distinct from summary-less Stops (A2-T03)"
];

export async function runSuite({ helpers, input }) {
  const { assert, assertRejects, mkdtempSync, step, stepAsync } = helpers;

  await stepAsync("prompt hook fails open when recall is unavailable (P3)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-hook-"));
    // Unreachable Ollama: recall cannot embed, so the hook must print nothing and exit 0.
    const out = execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
      cwd: root,
      env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir, OLLAMA_HOST: "http://127.0.0.1:1", SELF_IMPROVE_HOOK_MODE: "smart" }),
      input: JSON.stringify({ prompt: "anything at all", cwd: dataDir }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    });
    assert(out === "", `Hook must stay silent on stdout when recall is unavailable. Got:\n${out}`);
    assert(existsSync(join(dataDir, "hook-events.jsonl")), "Hook must still log the raw event before failing open.");
    assert(!existsSync(join(dataDir, "sessions.jsonl")), "Prompt hook must not create a session.");
  });

  await stepAsync("prompt hook exits within budget when Ollama accepts and hangs (P3)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-hook-hang-"));
    const server = createServer(() => {});
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address !== "string", `Hang server must listen on a TCP port. Got: ${JSON.stringify(address)}`);
    const startedAt = Date.now();
    try {
      const out = execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
        cwd: root,
        env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir, OLLAMA_HOST: `http://127.0.0.1:${address.port}`, SELF_IMPROVE_HOOK_MODE: "smart" }),
        input: JSON.stringify({ prompt: "anything at all", cwd: dataDir }),
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"]
      });
      assert(out === "", `Hook must stay silent on stdout when recall hangs. Got:\n${out}`);
      assert(Date.now() - startedAt < 7_000, "Hook must exit within its recall budget plus process margin.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await stepAsync("prompt hook exits within budget when a live fresh .write.lock is held (T3)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const original = process.env.SELF_IMPROVE_HOOK_BUDGET_MS;
    try {
      delete process.env.SELF_IMPROVE_HOOK_BUDGET_MS;
      assert(loadConfig().hookBudgetMs === 3000, "Absent SELF_IMPROVE_HOOK_BUDGET_MS must default to 3000.");
      process.env.SELF_IMPROVE_HOOK_BUDGET_MS = "1200";
      assert(loadConfig().hookBudgetMs === 1200, "SELF_IMPROVE_HOOK_BUDGET_MS must be honored.");
    } finally {
      if (original === undefined) delete process.env.SELF_IMPROVE_HOOK_BUDGET_MS;
      else process.env.SELF_IMPROVE_HOOK_BUDGET_MS = original;
    }

    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-hook-lock-"));
    // Contended-lock regression (design plan §T3/§P3): a live-pid, fresh-timestamp .write.lock is
    // neither dead nor stale, so stealIfStale never reclaims it — without a deadline the hook's
    // leading appendRawEvent waits the full 35s WRITE_LOCK_WAIT_MS, far past the hook budget.
    const lockDir = join(dataDir, ".write.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "meta.json"), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), "utf8");
    const startedAt = Date.now();
    const out = execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
      cwd: root,
      env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir, OLLAMA_HOST: "http://127.0.0.1:1", SELF_IMPROVE_HOOK_MODE: "smart", SELF_IMPROVE_HOOK_BUDGET_MS: "1000" }),
      input: JSON.stringify({ prompt: "anything at all", cwd: dataDir }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 20_000
    });
    assert(out === "", `Hook must stay silent on stdout on a deadline lock miss. Got:\n${out}`);
    assert(Date.now() - startedAt < 10_000, "Hook must exit within the configured budget plus process margin, not the 35s lock wait.");
    assert(existsSync(join(lockDir, "meta.json")), "A deadline lock miss must not steal a live fresh holder's lock.");
    assert(!existsSync(join(dataDir, "hook-events.jsonl")), "A deadline lock miss must not have appended the raw event.");
    // Post-miss diagnostics go to the lock-free bounded hook-errors log — never back through the
    // same contended store lock.
    const errLog = readFileSync(join(dataDir, "hook-errors.jsonl"), "utf8");
    assert(errLog.includes("store lock"), `hook-errors.jsonl must record the lock-wait deadline miss. Got:\n${errLog}`);
  });

  await stepAsync("hook off mode records nothing before reading stdin (A1-T03)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-hook-off-"));
    const out = execFileSync("node", [join(root, "dist", "hook.js"), "PostToolUse", "codex"], {
      cwd: root,
      env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir, SELF_IMPROVE_HOOK_MODE: "off" }),
      input: JSON.stringify({ tool: "x" }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    });
    assert(out === "", `Off hook must stay silent. Got:\n${out}`);
    assert(!existsSync(join(dataDir, "hook-events.jsonl")), "Off hook must not persist hook-events.jsonl.");
  });

  await stepAsync("hook top-level failures fail open (A1-T03)", async () => {
    const dataFile = join(mkdtempSync(join(tmpdir(), "verify-offline-hook-failopen-")), "not-a-dir");
    writeFileSync(dataFile, "file blocks dataDir mkdir", "utf8");
    const out = execFileSync("node", [join(root, "dist", "hook.js"), "PostToolUse", "codex"], {
      cwd: root,
      env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataFile, SELF_IMPROVE_HOOK_MODE: "smart" }),
      input: JSON.stringify({ tool: "x" }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    });
    assert(out === "", `Fail-open hook must stay silent. Got:\n${out}`);
  });

  await stepAsync("recall injection builds the pull context file, pointer, and echoNonce evidence (R7-E1)", async () => {
    const { buildRecallInjection } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));

    // R7-E1: the context file keeps the context header + `## Recalled Memory IDs` manifest (the worker's
    // parse target) and gains a `## Usage Echo` section naming the dataDir-absolute echo path. The
    // evidence event lists exactly the injected ids and carries harness/cwd/receivedAt plus
    // echoNonce/contextPath so the drain can bind evidence ↔ context ↔ echo and scope credit.
    const memories = [
      { id: "mem-a", title: "A", action: "do a" },
      { id: "mem-b", title: "B", lesson: "lesson b" }
    ];
    const dataDir = "/data/mm";
    const meta = { harness: "codex", cwd: "/repos/x", receivedAt: "2026-07-02T00:00:00.000Z", dataDir, nonce: "abc123", sessionId: "sess-xyz" };
    const { contextPath, echoPath, contextFile, pointer, knowledgeMarker, knowledgePathsMarker, evidenceEvent } = buildRecallInjection(memories, meta);

    // Paths are absolute under dataDir (no dirty worktree / cwd collision).
    assert(contextPath === join(dataDir, "context", "abc123.md"), `contextPath must be <dataDir>/context/<nonce>.md. Got: ${contextPath}`);
    assert(echoPath === join(dataDir, "echo", "abc123"), `echoPath must be <dataDir>/echo/<nonce>. Got: ${echoPath}`);

    // Context file: header + manifest + Usage Echo instruction naming the echo path.
    assert(contextFile.includes("# Self-Improvement Context"), "Context file must keep the context header.");
    assert(contextFile.includes("## Recalled Memory IDs\nmem-a, mem-b"), `Context file must expose the id manifest line. Got:\n${contextFile}`);
    assert(contextFile.includes("## Usage Echo"), "Context file must carry the Usage Echo section.");
    assert(contextFile.includes(echoPath), "Usage Echo must name the dataDir-absolute echo path.");

    // Pointer: exactly the self-describing one-liner naming the absolute context path.
    assert(pointer === `Memory context: ${contextPath} — read it before working; it lists recalled memories and how to echo the ids you use.`, `Pointer line format is fixed. Got: ${pointer}`);
    assert(knowledgeMarker === undefined, "Memory-only injection must not emit a knowledge-served marker.");
    assert(knowledgePathsMarker === undefined, "Memory-only injection must not emit a knowledge-paths marker.");

    assert(evidenceEvent.event === "MemoryInjection", "Evidence event must be a MemoryInjection.");
    assert(JSON.stringify(evidenceEvent.injectedMemoryIds) === JSON.stringify(["mem-a", "mem-b"]), "Evidence must list exactly the injected ids (credit upper bound).");
    assert(evidenceEvent.harness === "codex" && evidenceEvent.cwd === "/repos/x" && evidenceEvent.receivedAt === meta.receivedAt, "Evidence must carry harness/cwd/receivedAt for drain scoping.");
    assert(evidenceEvent.echoNonce === "abc123" && evidenceEvent.contextPath === contextPath, "Evidence must carry echoNonce + contextPath binding it to the context/echo files (R7-E1).");
    // R7-E2 rung 2: the shared harness session id is stamped on the evidence so a Stop carrying the same
    // id can resolve its injections without any driver cooperation.
    assert(evidenceEvent.sessionId === "sess-xyz", "Evidence must carry the harness sessionId for nonce-first binding rung 2 (R7-E2).");
  });

  await stepAsync("recallPointer nonce extraction: match-all, opaque, separator-agnostic (R7-E2)", async () => {
    const { extractPointerNonces } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    // MM owns the pointer format; the driver echoes it as opaque bytes. The parser pulls every
    // context/<nonce> the string names (typically one), tolerant of / or \ separators and surrounding text.
    // Nonces are randomUUID().slice(0,8) — 8 lowercase hex chars (see hook.ts).
    assert(
      JSON.stringify(extractPointerNonces("Memory context: /data/mm/context/abc12345.md — read it before working.")) === JSON.stringify(["abc12345"]),
      "A single forward-slash pointer must yield exactly its nonce."
    );
    assert(
      JSON.stringify(extractPointerNonces("Memory context: C:\\data\\mm\\context\\def45678.md — read it.")) === JSON.stringify(["def45678"]),
      "A backslash (Windows) pointer must yield its nonce."
    );
    // Concatenated multi-pointer string → every nonce, in order, deduped.
    assert(
      JSON.stringify(extractPointerNonces("ctx /d/context/11111111.md and /d/context/22222222.md and /d/context/11111111.md")) === JSON.stringify(["11111111", "22222222"]),
      "A concatenated multi-pointer string must bind every distinct nonce it names."
    );
    // A7-T08: 'context/' inside an unrelated path segment must NOT match — the finding this anchor fixes.
    assert(JSON.stringify(extractPointerNonces("/repo/mycontext/abc12345.md")) === JSON.stringify([]), "A 'context' embedded in another segment must not match.");
    // No context/<nonce> occurrence → empty (drain falls to the next ladder rung).
    assert(JSON.stringify(extractPointerNonces("mm-knowledge-served: 2")) === JSON.stringify([]), "The knowledge-served marker must not look like a context pointer.");
    assert(JSON.stringify(extractPointerNonces("no pointer here")) === JSON.stringify([]), "A string with no context/<nonce> must yield no nonces.");
    assert(JSON.stringify(extractPointerNonces("")) === JSON.stringify([]), "An empty pointer must yield no nonces.");
  });

  await stepAsync("recall emit is fail-open: write first, pointer only on success, no dangling pointer (R7-E1)", async () => {
    const { emitRecallInjection } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    const memories = [{ id: "mem-a", title: "A", action: "do a" }];
    const meta = { harness: "codex", cwd: "/repos/x", receivedAt: "2026-07-02T00:00:00.000Z", dataDir: "/data/mm", nonce: "n1" };

    // Success path: context written first, then pointer printed, then evidence appended.
    const order = [];
    let printed, appended;
    await emitRecallInjection(memories, meta, {
      writeContext: async (path, content) => { order.push("write"); assert(content.includes("mem-a"), "write must receive the context file body."); },
      print: (line) => { order.push("print"); printed = line; },
      appendEvidence: async (event) => { order.push("evidence"); appended = event; },
      onError: async () => { throw new Error("must not log on success"); }
    });
    assert(JSON.stringify(order) === JSON.stringify(["write", "print", "evidence"]), `Order must be write → print → evidence. Got: ${JSON.stringify(order)}`);
    assert(printed && printed.startsWith("Memory context: "), "Pointer must be printed on success.");
    assert(appended && appended.event === "MemoryInjection" && appended.echoNonce === "n1", "Evidence with echoNonce must be appended on success.");

    const knowledgePrinted = [];
    await emitRecallInjection(memories, meta, {
      writeContext: async () => {},
      print: (line) => { knowledgePrinted.push(line); },
      appendEvidence: async () => {},
      onError: async () => { throw new Error("must not log on success"); }
    }, [{ path: "docs/knowledge/x.md", summary: "X" }, { path: "docs/knowledge/y.md", summary: "Y" }]);
    assert(
      JSON.stringify(knowledgePrinted) === JSON.stringify([
        knowledgePrinted[0],
        "mm-knowledge-served: 2",
        "mm-knowledge-paths: kn:docs/knowledge/x.md, kn:docs/knowledge/y.md"
      ]) && knowledgePrinted[0].startsWith("Memory context: "),
      `Served knowledge must print the count and bounded path markers after the pointer. Got: ${JSON.stringify(knowledgePrinted)}`
    );

    // Fail path: context write throws → no pointer (never dangle), no evidence, error logged.
    let printedOnFail = false, appendedOnFail = false, logged;
    await emitRecallInjection(memories, meta, {
      writeContext: async () => { throw new Error("disk full"); },
      print: () => { printedOnFail = true; },
      appendEvidence: async () => { appendedOnFail = true; },
      onError: async (error) => { logged = error; }
    });
    assert(!printedOnFail, "A failed context write must NOT print a pointer (no dangling pointer).");
    assert(!appendedOnFail, "A failed context write must NOT record injection evidence (no orphan for the drain).");
    assert(logged instanceof Error && logged.message === "disk full", "A failed context write must be logged via onError (fail-open).");
  });

  await stepAsync("checkpoint detector trusts only user-authored text for design decisions (P7)", async () => {
    const { detectCheckpoint } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    assert(detectCheckpoint("UserPromptSubmit", { prompt: "Decision: adopt lazy drain." }) === "design_decision_evidence", "Design decision in a user prompt must be a checkpoint.");
    // A sanitized long prompt becomes {truncated, preview}; the preview must still be inspected.
    assert(
      detectCheckpoint("UserPromptSubmit", { prompt: { truncated: true, bytes: 9000, preview: "We chose to drain lazily" } }) === "design_decision_evidence",
      "Design decision in a truncated prompt preview must still be detected."
    );
    // P7: a tool event whose payload JSON merely contains decision-ish words must NOT trigger it.
    assert(detectCheckpoint("PostToolUse", { tool_response: "Decision tree output: chose to branch left" }) === undefined, "Tool payload JSON must not trigger design_decision_evidence (P7).");
    assert(detectCheckpoint("Stop", {}) === "hook_stop", "Stop must map to hook_stop.");
    assert(detectCheckpoint("PreCompact", {}) === "hook_precompact", "PreCompact must map to hook_precompact.");
  });

  await stepAsync("checkpoint detector suppresses relay bookkeeping Stops at the source", async () => {
    const { detectCheckpoint } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    // A relay bookkeeping Stop ({task, result}, even carrying sessionOutcome) has an all-relay-bookkeeping
    // extraction window and no usedMemoryIds/recallPointer/sessionId, so it always extracts to nothing and
    // credits nothing. Suppress it at creation so it never enters the pipeline as a guaranteed skip (the
    // per-checkpoint event-log read + durable candidate-error line the drain would otherwise pay).
    assert(
      detectCheckpoint("Stop", { task: "T1", result: "success: done", summary: "relay session T1", sessionOutcome: "success" }) === undefined,
      "Relay bookkeeping Stop ({task, result}) must not create a checkpoint."
    );
    // A real worker Stop (no task+result) still checkpoints — its credit fields must survive.
    assert(
      detectCheckpoint("Stop", { sessionOutcome: "success", usedMemoryIds: ["m1"] }) === "hook_stop",
      "A credit-bearing worker Stop must still create a checkpoint."
    );
    // Only one of task/result is not the bookkeeping signature — still a checkpoint.
    assert(detectCheckpoint("Stop", { task: "T1" }) === "hook_stop", "A Stop with task but no result must still checkpoint.");
  });

  await stepAsync("recall query unwraps a sanitized {truncated, preview} prompt (F4)", async () => {
    const { eventText } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    // A >4000-char prompt is stored as {truncated, preview}; the recall query must be the preview,
    // not JSON.stringify noise like {"truncated":true,...}.
    const q = eventText({ prompt: { truncated: true, bytes: 9000, preview: "fix the flaky retry test" } }, "");
    assert(q === "fix the flaky retry test", "eventText must unwrap a truncated prompt preview.");
    assert(eventText({ message: "plain message" }, "") === "plain message", "eventText must read a plain string field.");
    assert(eventText(undefined, "raw fallback") === "raw fallback", "eventText must fall back to raw when the payload is not an object.");
  });

  await stepAsync("drain persists offsets atomically and holds retryable failures for retry (P6)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-drain-"));
    const store = await makeStore(dataDir); // ollamaHost is unreachable on purpose
    await store.appendRawEvent({ event: "UserPromptSubmit", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/beta", harness: "codex", payload: { prompt: "plain prompt with no hint" } });
    await store.appendRawEvent({ event: "Stop", receivedAt: "2026-06-30T00:01:00.000Z", cwd: "/repos/beta", harness: "codex", payload: { summary: "checkpoint" } });
    // P6: appendRawEvent only queues the checkpoint marker; nothing is derived inline.
    assert(!existsSync(join(dataDir, "candidates.jsonl")), "appendRawEvent must not extract candidates inline (P6).");

    await store.drainPending(); // must resolve even though extraction cannot reach Ollama
    const state = JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8"));
    // Extraction fails because Ollama is unreachable — a retryable error, so the checkpoint offset
    // must NOT advance (it is retried next drain). The scanned event offset still advances.
    assert(state.checkpointOffset === 0, `Retryable extraction failure must not advance the checkpoint offset. Got: ${state.checkpointOffset}`);
    assert(state.eventOffset === 2, `Drain must record the scanned event offset. Got: ${state.eventOffset}`);
    assert(!existsSync(join(dataDir, "pipeline-state.json.tmp")), "pipeline-state write must be atomic (no leftover .tmp).");

    const errCount = () => readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8").trim().split(/\r?\n/).length;
    assert(existsSync(join(dataDir, "candidate-errors.jsonl")) && errCount() >= 1, "Drain extraction failure must be logged to candidate-errors.jsonl, not thrown.");
    const before = errCount();
    const retrySummary = await store.drainPending(); // retryable checkpoint is re-attempted (Ollama still down)
    assert(errCount() > before, "A retryable checkpoint must be re-attempted on the next drain, not silently dropped.");
    assert(JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8")).checkpointOffset === 0, "Retryable checkpoint offset must stay put across drains until it succeeds.");
    // A3-T03: a retryable break must surface as a distinct stop reason so process_pending can tell
    // "nothing pending" apart from "Ollama down" — a retryable outage is not a poison failure.
    assert(retrySummary.stopReason === "retryable-failure", `A retryable Ollama outage must report stopReason "retryable-failure". Got: ${JSON.stringify(retrySummary)}`);
    assert(retrySummary.failures === 0, `A retryable break must not be counted as a poison failure. Got: ${JSON.stringify(retrySummary)}`);
    assert(typeof retrySummary.lastError === "string" && retrySummary.lastError.length > 0, `A retryable stop must carry the outage message in lastError. Got: ${JSON.stringify(retrySummary)}`);
  });

  await stepAsync("relay bookkeeping Stops are suppressed at creation; drain still skips any legacy one (A2-T03)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-bookkeeping-stop-"));
    const store = await makeStore(dataDir, { drainBudget: 1 });
    // (c) source suppression: a relay bookkeeping Stop logs its raw event (recall/echo evidence survives)
    // but creates NO checkpoint, so the relay's per-task Stop flood never enters the pipeline as a
    // guaranteed drain skip (the per-checkpoint event-log read + durable candidate-error line it used to pay).
    for (const n of [0, 1]) {
      await store.appendRawEvent({
        event: "Stop",
        receivedAt: `2026-07-04T00:0${n}:00.000Z`,
        cwd: "/repos/memory-manager",
        harness: "relay",
        payload: { task: `A2-T0${n}`, result: "success", summary: "bookkeeping only", sessionOutcome: "success" }
      });
    }
    const cpPath = join(dataDir, "checkpoints.jsonl");
    const rawPath = join(dataDir, "hook-events.jsonl");
    assert(!existsSync(cpPath), "Relay bookkeeping Stops must not create checkpoints (suppressed at source).");
    // Source reduction: a relay bookkeeping Stop is dropped whole — not even logged as a raw event (its only
    // reader was the status tail; it is evidence for no extraction/credit). hook-events.jsonl stays empty
    // for a pure relay bookkeeping stream.
    assert(!existsSync(rawPath) || readFileSync(rawPath, "utf8").trim() === "", "Relay bookkeeping Stops must not be logged as raw events.");
    const noop = await store.drainPending();
    assert(noop.checkpoints === 0 && noop.extractions === 0, `No checkpoints → drain is a no-op. Got: ${JSON.stringify(noop)}`);

    // Defense-in-depth: a legacy relay bookkeeping checkpoint + its window events (written before this
    // suppression existed, or via any path that bypasses appendRawEvent) are still skipped as
    // bookkeeping-only by the drain guard — never extracted — so an existing backlog stays safe and advances
    // without calling generate. Seed both directly since appendRawEvent no longer logs relay Stops.
    const legacyEvents = [0, 1].map((n) => JSON.stringify({ id: `ev${n}`, event: "Stop", receivedAt: `2026-07-04T00:0${n}:00.000Z`, cwd: "/repos/memory-manager", harness: "relay", payload: { task: `A2-T0${n}`, result: "success" } })).join("\n") + "\n";
    writeFileSync(rawPath, legacyEvents);
    const legacy = { id: "checkpoint-2026-07-04-legacy01", reason: "hook_stop", event: "Stop", receivedAt: "2026-07-04T00:01:00.000Z", harness: "relay", cwd: "/repos/memory-manager", payload: { task: "legacy", result: "success" } };
    writeFileSync(cpPath, JSON.stringify(legacy) + "\n");
    const summary = await store.drainPending();
    const state = JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8"));
    assert(summary.extractions === 0, `Legacy bookkeeping checkpoint must not call generate. Got: ${summary.extractions}`);
    assert(summary.checkpoints === 1 && state.checkpointOffset === 1, `Legacy bookkeeping checkpoint must advance. Got summary=${JSON.stringify(summary)} state=${JSON.stringify(state)}`);
    const errors = readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert(errors.length === 1 && errors.every((entry) => String(entry.message).includes("bookkeeping-only")), `Legacy skip must be logged as bookkeeping-only. Got: ${JSON.stringify(errors)}`);
  });

  await stepAsync("real harness payload fixtures keep user prompts distinct from summary-less Stops (A2-T03)", async () => {
    const { eventText, detectCheckpoint } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    const codexPrompt = { hook_event_name: "UserPromptSubmit", turn_id: "turn-17", prompt: "implement A2-T03" };
    const summarylessStop = { hook_event_name: "Stop", turn_id: "turn-17" };
    assert(eventText(codexPrompt, "") === "implement A2-T03", "Codex UserPromptSubmit fixture must expose the user prompt despite hook metadata.");
    assert(detectCheckpoint("Stop", summarylessStop) === "hook_stop", "A real Stop without summary must still queue a hook_stop checkpoint.");
  });

}
