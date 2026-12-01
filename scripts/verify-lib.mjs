import { execFileSync as execFileSyncRaw, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync as mkdtempSyncRaw, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

const EXEC_FILE_SYNC_TIMEOUT_MS = 30_000;

export function execFileSync(file, args, options = {}) {
  return execFileSyncRaw(file, args, { ...options, timeout: options.timeout ?? EXEC_FILE_SYNC_TIMEOUT_MS });
}

export function execNpm(args, options) {
  if (process.env.npm_execpath) {
    return execFileSync(process.execPath, [process.env.npm_execpath, ...args], options);
  }
  return execFileSync(process.platform === "win32" ? "cmd.exe" : "npm", process.platform === "win32" ? ["/d", "/s", "/c", "npm", ...args] : args, options);
}

export function sanitizedEnv(overrides = {}) {
  const next = { ...process.env };
  for (const key of Object.keys(next)) {
    if (key.startsWith("SELF_IMPROVE_") || key.startsWith("OLLAMA_")) delete next[key];
  }
  return { ...next, ...overrides };
}

export const memoryTemplate = (overrides) => ({
  id: "mem-1", kind: "insight", title: "valid", summary: "valid one", content: "", context: "",
  lesson: "", action: "", evidence: "", related: [], project: "p", harness: "h", tags: [],
  importance: "medium", source: "agent-report", state: "candidate", usefulness: 0,
  archiveCandidate: false, archiveReason: "", occurredAt: "2026-06-30T00:00:00.000Z",
  createdAt: "2026-06-30T00:00:00.000Z", updatedAt: "2026-06-30T00:00:00.000Z",
  embeddingModel: "nomic-embed-text", embeddingVersion: "nomic-embed-text#text-v2", embeddingDim: 1, embedding: [0.1],
  ...overrides
});

export function assertExactManifest(actual, expected, label = "verification") {
  const mismatch = actual.length !== expected.length
    || actual.some((entry, index) => entry !== expected[index]);
  if (mismatch) {
    throw new Error(`${label} manifest mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export async function makeStore(dataDir, overrides = {}) {
  // Keep the env-derived data dir aligned with this store's explicit one: ollama.ts recordUsage
  // (llm-usage.jsonl) resolves its target from MEMORY_MANAGER_DATA_DIR at call time, so without
  // this a mock-LLM test would append usage rows into the REAL user store.
  process.env.MEMORY_MANAGER_DATA_DIR = dataDir;
  const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
  return new MemoryStore({
    dataDir,
    ollamaHost: "http://127.0.0.1:1",
    embedModel: "nomic-embed-text",
    obsidianFolder: "Self Improvement/Failures",
    repoMemoryFolder: ".memory/agent",
    graphifyDir: join(dataDir, "graphify"),
    hookMode: "smart",
    minScore: 0,
    ...overrides
  });
}

export const VERIFY_EVENT_PREFIX = "@@VERIFY_EVENT@@";

export function createVerifyHelpers({ expectedChecks = 0, expectedStepNames, onEvent = () => {} } = {}) {
  const checks = [];
  const tmpDirs = [];
  const expectedNames = expectedStepNames ?? Array.from({ length: expectedChecks }, () => undefined);

  function beginStep(name) {
    const expected = expectedNames[checks.length];
    if (expected !== undefined && name !== expected) {
      throw new Error(`verification step order mismatch at ${checks.length}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(name)}`);
    }
    onEvent({ type: "step-start", name, index: checks.length });
  }

  function finishStep(name, status, error) {
    const check = { name, status };
    checks.push(check);
    onEvent({
      type: "step-result",
      name,
      index: checks.length - 1,
      status,
      ...(error ? { error: error?.stack ?? error?.message ?? String(error) } : {})
    });
  }

  function step(name, fn) {
    beginStep(name);
    try {
      fn();
      finishStep(name, "ok");
    } catch (error) {
      finishStep(name, "failed", error);
      throw error;
    }
  }

  async function stepAsync(name, fn) {
    beginStep(name);
    try {
      await fn();
      finishStep(name, "ok");
    } catch (error) {
      finishStep(name, "failed", error);
      throw error;
    }
  }

  async function assertRejects(fn, includes, message) {
    try {
      await fn();
    } catch (error) {
      assert(String(error?.message ?? error).includes(includes), message);
      return;
    }
    assert(false, message);
  }

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  function printChecks() {
    for (const check of checks) {
      console.log(`${check.status === "ok" ? "PASS" : "FAIL"} ${check.name}`);
    }
    if (expectedChecks > checks.length) {
      console.log(`${expectedChecks - checks.length} checks not run`);
    }
  }

  function assertComplete() {
    const expectedCount = expectedStepNames?.length ?? expectedChecks;
    if (checks.length !== expectedCount) {
      throw new Error(`verification expected exactly ${expectedCount} checks, completed ${checks.length}`);
    }
    if (expectedStepNames) assertExactManifest(checks.map(({ name }) => name), expectedStepNames, "verification steps");
    if (checks.some(({ status }) => status !== "ok")) throw new Error("verification cannot complete with failed steps");
  }

  function mkdtempSync(prefix) {
    const dir = mkdtempSyncRaw(prefix);
    tmpDirs.push(dir);
    return dir;
  }

  function cleanupTmpDirs() {
    for (const dir of tmpDirs.reverse()) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function printTmpDirs() {
    if (tmpDirs.length === 0) return;
    console.error("Temporary dirs preserved for inspection:");
    for (const dir of tmpDirs) console.error(`  ${dir}`);
  }

  return { assert, assertComplete, assertRejects, checks, cleanupTmpDirs, mkdtempSync, printChecks, printTmpDirs, step, stepAsync };
}

export function runVerifySuites({ lane, manifest, config = {}, workerPath = join(root, "scripts", "verify-suite-worker.mjs") }) {
  const suiteNames = manifest.map(({ name }) => name);
  if (new Set(suiteNames).size !== suiteNames.length) {
    throw new Error(`${lane} suite manifest contains duplicate names`);
  }

  const allSteps = [];
  const tempRoots = [];
  try {
    for (const suite of manifest) {
      if (!existsSync(suite.path)) throw new Error(`${lane} suite is missing: ${suite.path}`);
      const tempRoot = mkdtempSyncRaw(join(tmpdir(), `memory-manager-${lane}-${suite.name}-`));
      tempRoots.push(tempRoot);
      const input = JSON.stringify({ version: 1, lane, suite: suite.name, tempRoot, config });
      const child = spawnSync(process.execPath, [workerPath, suite.path, input], {
        cwd: root,
        encoding: "utf8",
        env: sanitizedEnv(),
        timeout: 300_000,
        maxBuffer: 16 * 1024 * 1024
      });
      const events = String(child.stdout ?? "")
        .split(/\r?\n/)
        .filter((line) => line.startsWith(VERIFY_EVENT_PREFIX))
        .map((line) => {
          try {
            return JSON.parse(line.slice(VERIFY_EVENT_PREFIX.length));
          } catch {
            throw new Error(`${lane}/${suite.name} emitted malformed verification event: ${line}`);
          }
        });
      const declared = events.find(({ type }) => type === "suite-start");
      if (!declared || declared.suite !== suite.name || !Array.isArray(declared.steps)) {
        throw new Error(`${lane}/${suite.name} did not declare a valid step manifest`);
      }
      if (child.status !== 0 || child.signal) {
        const completed = events.filter(({ type }) => type === "step-result");
        const suiteError = events.findLast(({ type }) => type === "suite-error")?.error ?? "";
        const reason = child.signal ? `signal ${child.signal}` : `exit ${child.status}`;
        throw new Error(`${lane}/${suite.name} failed with ${reason} after ${completed.length}/${declared.steps.length} steps\n${suiteError}\n${child.stderr ?? ""}`);
      }
      const completed = events.filter(({ type }) => type === "step-result");
      assertExactManifest(completed.map(({ name }) => name), declared.steps, `${lane}/${suite.name} steps`);
      if (completed.some(({ status }) => status !== "ok")) throw new Error(`${lane}/${suite.name} reported a failed step`);
      const expectedProtocol = ["suite-start"];
      for (const name of declared.steps) expectedProtocol.push(`step-start:${name}`, `step-result:${name}`);
      expectedProtocol.push("suite-complete");
      assertExactManifest(
        events.map((event) => event.name ? `${event.type}:${event.name}` : event.type),
        expectedProtocol,
        `${lane}/${suite.name} event protocol`
      );
      allSteps.push(...completed.map(({ name }) => name));
    }
    for (const dir of tempRoots.reverse()) rmSync(dir, { recursive: true, force: true });
    return allSteps;
  } catch (error) {
    error.tempRoots = tempRoots;
    throw error;
  }
}
