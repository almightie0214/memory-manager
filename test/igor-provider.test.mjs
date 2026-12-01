import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "test-igor-provider-"));
const workspace = mkdtempSync(join(tmpdir(), "test-igor-rpc-workspace-"));
const extraRoots = [];
after(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
  for (const root of extraRoots) rmSync(root, { recursive: true, force: true });
});
process.env.MEMORY_MANAGER_DATA_DIR = dataDir;
process.env.NODE_ENV = "test";
process.env.MM_IGOR_TEST_BUNDLE = new URL("./fixtures/fake-igor-rpc.mjs", import.meta.url).pathname
  .replace(/^\/([A-Za-z]:\/)/, "$1");

function configureRpc(config = {}) {
  writeFileSync(join(workspace, "fake-igor-config.json"), JSON.stringify(config), "utf8");
  writeFileSync(join(workspace, "fake-igor-calls.jsonl"), "", "utf8");
}

function settings(overrides = {}) {
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({
    extractProvider: "igor",
    igorAccountId: "acc-active",
    allowRemoteLlm: true,
    ...overrides,
  }), "utf8");
}

function requests() {
  return entries()
    .filter((entry) => entry.kind === "request")
    .map((entry) => entry.request);
}

function entries() {
  return readFileSync(join(workspace, "fake-igor-calls.jsonl"), "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function storeAt(storeDataDir) {
  const previous = process.env.MEMORY_MANAGER_DATA_DIR;
  process.env.MEMORY_MANAGER_DATA_DIR = storeDataDir;
  try {
    const [{ loadConfig }, { MemoryStore }] = await Promise.all([
      import("../dist/config.js"),
      import("../dist/store.js"),
    ]);
    return new MemoryStore(loadConfig());
  } finally {
    if (previous === undefined) delete process.env.MEMORY_MANAGER_DATA_DIR;
    else process.env.MEMORY_MANAGER_DATA_DIR = previous;
  }
}

test("igor extraction uses typed RPC with selected account and no CLI/JSONL coupling", async () => {
  configureRpc();
  settings({ igorProvider: "claude" });
  const { generateJson } = await import("../dist/ollama.js");
  assert.deepEqual(
    await generateJson("http://localhost:11434", "gpt-5.6-luna", "extract the things", { workspace }),
    { candidates: [] },
  );

  const run = requests().find((request) => request.method === "run.start");
  assert.equal(entries().find((entry) => entry.kind === "start")?.cwd, workspace);
  assert.equal(run.params.account_id, "acc-active");
  assert.equal(run.params.workspace, workspace);
  assert.equal(run.params.input, "extract the things");
  assert.equal(run.params.invocation.max_steps, 3);
  assert.equal(run.params.invocation.read_only, true);
  assert.equal(run.params.invocation.model, "gpt-5.6-luna");
  assert.equal(
    JSON.stringify(run).includes("igorProvider"),
    false,
    "legacy igorProvider must be ignored, not migrated",
  );
});

test("igor provider requires remote-LLM consent and preserves the queued window", async () => {
  configureRpc();
  settings({ allowRemoteLlm: false });
  const { generateJson, OllamaError } = await import("../dist/ollama.js");
  await assert.rejects(generateJson("http://localhost:11434", "gpt-5.6-luna", "p", { workspace }), (error) => {
    assert.ok(error instanceof OllamaError);
    assert.ok(error.retryable);
    assert.match(error.message, /allowRemoteLlm|SELF_IMPROVE_ALLOW_REMOTE_LLM/);
    return true;
  });
  assert.deepEqual(requests(), [], "consent must be checked before spawning Igor");
});

test("Igor requires an explicit extraction workspace and never falls back to process.cwd()", async () => {
  configureRpc();
  settings();
  const { generateJson, OllamaError } = await import("../dist/ollama.js");
  await assert.rejects(generateJson("http://localhost:11434", "gpt-5.6-luna", "secret prompt"), (error) => {
    assert.ok(error instanceof OllamaError);
    assert.ok(error.retryable);
    assert.match(error.message, /explicit.*workspace/i);
    return true;
  });
  assert.deepEqual(requests(), [], "missing workspace must fail before spawning Igor or transmitting the prompt");
});

test("store extraction forwards the checkpoint/window cwd to both child cwd and RPC workspace", async () => {
  const storeDataDir = mkdtempSync(join(tmpdir(), "test-igor-store-"));
  const checkpointWorkspace = mkdtempSync(join(tmpdir(), "test-igor-checkpoint-workspace-"));
  extraRoots.push(storeDataDir, checkpointWorkspace);
  writeFileSync(join(storeDataDir, "settings.json"), JSON.stringify({
    extractProvider: "igor",
    igorAccountId: "acc-active",
    allowRemoteLlm: true,
  }), "utf8");
  writeFileSync(join(checkpointWorkspace, "fake-igor-config.json"), "{}", "utf8");
  writeFileSync(join(checkpointWorkspace, "fake-igor-calls.jsonl"), "", "utf8");
  writeFileSync(join(storeDataDir, "hook-events.jsonl"), JSON.stringify({
    id: "event-workspace",
    event: "UserPromptSubmit",
    receivedAt: "2026-07-29T00:00:00.000Z",
    harness: "codex",
    cwd: checkpointWorkspace,
    payload: { prompt: "capture a durable preference" },
  }) + "\n", "utf8");
  writeFileSync(join(storeDataDir, "checkpoints.jsonl"), JSON.stringify({
    id: "checkpoint-workspace",
    reason: "explicit_finish_task",
    receivedAt: "2026-07-29T00:00:01.000Z",
    harness: "codex",
    cwd: checkpointWorkspace,
  }) + "\n", "utf8");

  const store = await storeAt(storeDataDir);
  try {
    const result = await store.drainPending({ waitForLock: true });
    assert.equal(result.extractions, 1);
  } finally {
    const { setLlmDataDir } = await import("../dist/ollama.js");
    setLlmDataDir(dataDir);
  }

  const rows = readFileSync(join(checkpointWorkspace, "fake-igor-calls.jsonl"), "utf8")
    .trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(rows.find((entry) => entry.kind === "start")?.cwd, checkpointWorkspace);
  assert.equal(
    rows.find((entry) => entry.request?.method === "run.start")?.request.params.workspace,
    checkpointWorkspace,
  );
});

test("a cwd-less mixed-workspace extraction fails safely before spawning Igor", async () => {
  const storeDataDir = mkdtempSync(join(tmpdir(), "test-igor-mixed-store-"));
  const workspaceA = mkdtempSync(join(tmpdir(), "test-igor-mixed-a-"));
  const workspaceB = mkdtempSync(join(tmpdir(), "test-igor-mixed-b-"));
  extraRoots.push(storeDataDir, workspaceA, workspaceB);
  writeFileSync(join(storeDataDir, "settings.json"), JSON.stringify({
    extractProvider: "igor",
    igorAccountId: "acc-active",
    allowRemoteLlm: true,
  }), "utf8");
  writeFileSync(join(storeDataDir, "hook-events.jsonl"), [
    {
      id: "event-a",
      event: "UserPromptSubmit",
      receivedAt: "2026-07-29T00:00:00.000Z",
      harness: "codex",
      cwd: workspaceA,
      payload: { prompt: "first project" },
    },
    {
      id: "event-b",
      event: "PostToolUse",
      receivedAt: "2026-07-29T00:00:00.500Z",
      harness: "codex",
      cwd: workspaceB,
      payload: { result: "second project" },
    },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
  writeFileSync(join(storeDataDir, "checkpoints.jsonl"), JSON.stringify({
    id: "checkpoint-mixed",
    reason: "explicit_finish_task",
    receivedAt: "2026-07-29T00:00:01.000Z",
    harness: "codex",
  }) + "\n", "utf8");

  const store = await storeAt(storeDataDir);
  try {
    const result = await store.drainPending({ waitForLock: true });
    assert.equal(result.stopReason, "retryable-failure");
    assert.match(result.lastError ?? "", /explicit.*workspace/i);
  } finally {
    const { setLlmDataDir } = await import("../dist/ollama.js");
    setLlmDataDir(dataDir);
  }
  assert.equal(
    [workspaceA, workspaceB].some((dir) => {
      try {
        return readFileSync(join(dir, "fake-igor-calls.jsonl"), "utf8").trim().length > 0;
      } catch {
        return false;
      }
    }),
    false,
    "mixed cwd must fail before any Igor process starts",
  );
});

test("missing or stale account selection fails before prompt and never falls back", async () => {
  configureRpc({ accounts: [] });
  settings({ igorAccountId: undefined });
  const { generateJson, OllamaError } = await import("../dist/ollama.js");
  await assert.rejects(generateJson("http://localhost:11434", "gpt-5.6-luna", "secret prompt", { workspace }), (error) => {
    assert.ok(error instanceof OllamaError);
    assert.ok(error.retryable);
    assert.match(error.message, /select.*Igor account|reselect/i);
    return true;
  });
  assert.deepEqual(requests(), [], "missing ID must fail without starting an RPC process");

  configureRpc({
    accounts: [{
      account_id: "acc-other",
      provider: "claude",
      label: "other",
      principal: "principal-other",
    }],
  });
  settings({ igorAccountId: "acc-stale" });
  await assert.rejects(generateJson("http://localhost:11434", "gpt-5.6-luna", "secret prompt", { workspace }), (error) => {
    assert.ok(error instanceof OllamaError);
    assert.ok(error.retryable);
    assert.match(error.message, /reselect/i);
    return true;
  });
  assert.deepEqual(requests().map((request) => request.method), ["initialize", "account.list"]);
  assert.ok(!JSON.stringify(requests()).includes("secret prompt"));
});

test("max_steps output is salvaged and latest usage is recorded", async () => {
  configureRpc({ outcome: "max_steps", output: '{"salvaged":true}' });
  settings();
  const { generateJson } = await import("../dist/ollama.js");
  assert.deepEqual(
    await generateJson("http://localhost:11434", "gpt-5.6-luna", "p", { workspace }),
    { salvaged: true },
  );

  let usage;
  for (let attempt = 0; attempt < 50 && !usage; attempt += 1) {
    try {
      usage = readFileSync(join(dataDir, "llm-usage.jsonl"), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line))
        .findLast((row) => row.provider === "igor");
    } catch {
      // Usage append is intentionally fire-and-forget.
    }
    if (!usage) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(usage?.promptTokens, 18);
  assert.equal(usage?.completionTokens, 5);
});

test("RPC timeout retains TimeoutError classification for drain deadline handling", async () => {
  configureRpc({ runMode: "timeout" });
  settings();
  process.env.OLLAMA_GENERATE_TIMEOUT_MS = "30";
  const { generateJson, OllamaError } = await import("../dist/ollama.js");
  try {
    await assert.rejects(generateJson("http://localhost:11434", "gpt-5.6-luna", "p", { workspace }), (error) => {
      assert.ok(error instanceof OllamaError);
      assert.equal(error.cause?.name, "TimeoutError");
      assert.equal(error.retryable, true);
      return true;
    });
  } finally {
    delete process.env.OLLAMA_GENERATE_TIMEOUT_MS;
  }
});

test("RPC EOF is retryable for the existing queued retry policy and is never replayed", async () => {
  configureRpc({ runMode: "eof" });
  settings();
  const { generateJson, OllamaError } = await import("../dist/ollama.js");
  await assert.rejects(generateJson("http://localhost:11434", "gpt-5.6-luna", "p", { workspace }), (error) => {
    assert.ok(error instanceof OllamaError);
    assert.equal(error.retryable, true);
    assert.match(error.message, /transport|terminated|EOF/i);
    return true;
  });
  assert.equal(requests().filter((request) => request.method === "run.start").length, 1);
});

test("a typed retryable RPC error preserves the checkpoint for a later drain", async () => {
  const storeDataDir = mkdtempSync(join(tmpdir(), "test-igor-retryable-store-"));
  const checkpointWorkspace = mkdtempSync(join(tmpdir(), "test-igor-retryable-workspace-"));
  extraRoots.push(storeDataDir, checkpointWorkspace);
  writeFileSync(join(storeDataDir, "settings.json"), JSON.stringify({
    extractProvider: "igor",
    igorAccountId: "acc-active",
    allowRemoteLlm: true,
  }), "utf8");
  writeFileSync(join(checkpointWorkspace, "fake-igor-config.json"), JSON.stringify({
    runError: {
      code: -32000,
      message: "provider temporarily unavailable",
      data: { code: "RPC_RUN_ADMISSION_DENIED", retryable: true },
    },
  }), "utf8");
  writeFileSync(join(checkpointWorkspace, "fake-igor-calls.jsonl"), "", "utf8");
  writeFileSync(join(storeDataDir, "hook-events.jsonl"), JSON.stringify({
    id: "event-retryable",
    event: "UserPromptSubmit",
    receivedAt: "2026-07-29T00:00:00.000Z",
    harness: "codex",
    cwd: checkpointWorkspace,
    payload: { prompt: "capture this after the provider recovers" },
  }) + "\n", "utf8");
  writeFileSync(join(storeDataDir, "checkpoints.jsonl"), JSON.stringify({
    id: "checkpoint-retryable",
    reason: "explicit_finish_task",
    receivedAt: "2026-07-29T00:00:01.000Z",
    harness: "codex",
    cwd: checkpointWorkspace,
  }) + "\n", "utf8");

  const store = await storeAt(storeDataDir);
  try {
    const result = await store.drainPending({ waitForLock: true });
    assert.equal(result.stopReason, "retryable-failure");
    assert.match(result.lastError ?? "", /temporarily unavailable/);
    const checkpoints = readFileSync(join(storeDataDir, "checkpoints.jsonl"), "utf8")
      .trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(checkpoints.some((checkpoint) => checkpoint.id === "checkpoint-retryable"), true);
  } finally {
    const { setLlmDataDir } = await import("../dist/ollama.js");
    setLlmDataDir(dataDir);
  }
});

test("embed role never routes to igor", async () => {
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ embedProvider: "igor" }), "utf8");
  const { readSettings } = await import("../dist/settings.js");
  assert.equal(readSettings(dataDir).embedProvider, undefined);
});
