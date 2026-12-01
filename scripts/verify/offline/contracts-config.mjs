// verify:offline — the fast gate (B9). Build + deterministic store/config/text/graph checks with
// NO Ollama dependency (no live daemon, no mock http server). `verify` stays the integration gate;
// this is the subset a pure store/config/text/graph change can run first. Every op used here
// (loadConfig, pure text/math/graph fns, store.appendRawEvent(success)/list/transitionMemory)
// avoids embedText/generateJson, so no Ollama is reached.
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertExactManifest, execFileSync, execNpm, memoryTemplate, root, sanitizedEnv } from "../../verify-lib.mjs";

export const expectedSteps = [
  "build",
  "U7 Igor RPC corpus is pinned and byte-for-byte unchanged",
  "U7 TypeScript client and vendored Igor satisfy the canonical RPC corpus",
  "R22-T01 pack dry-run includes runnable bins and excludes repository-only content",
  "R18-T10 node:test lane: R18 regressions in test/**/*.test.mjs are discovered and green",
  "A7-T05 MCP schemas: empty failure rejected, status enum, caps, offset, repoDir",
  "config validates hook mode against off|raw|smart",
  "config blocks non-loopback and malformed OLLAMA_HOST unless explicitly opted in (T2/P2)",
  "ollama fetch layer refuses non-loopback hosts without opt-in, retryable (T2)",
  "MCP and drain CLI abort at startup on a blocked OLLAMA_HOST; hook fails open with a bounded log (T2)",
  "event-log retention cap is env-overridable, default 5000 (C4)",
  "context/echo TTL is env-overridable, default 7 days (R7-E2)",
  "extraction context budget is env-overridable, default 8192, min 2048 (R9)",
  "numeric env out of range warns, minScore range-checks, budgets clamp (A5-T04)",
  "token estimator is monotonic and CJK-conservative (R9)",
  "oversized window trims oldest-first with a loud omission note (R9)",
  "a single event larger than the budget is kept, not dropped to empty (R9)",
  "value-aware trim preserves the user prompt and drops tool events first (A3-T04)",
  "LLM candidate output is capped to CANDIDATE_CAP (A3-T04)",
  "extraction prompt lists every memoryKind (A7-T03: derived, not hardcoded)",
  "echo-file parser tolerates whitespace and blank lines (R7-E2)",
  "text helpers are deterministic",
  "list_candidates renders actionable review entries (C3)",
  "cosine similarity is bounded and correct",
  "graph build and expansion are deterministic",
  "graph expansion skips hub nodes (Q2)"
];

export async function runSuite({ helpers, input }) {
  const { assert, assertRejects, mkdtempSync, step, stepAsync } = helpers;

  step("build", () => execNpm(["run", "build"], { cwd: root, stdio: "pipe" }));

  step("U7 Igor RPC corpus is pinned and byte-for-byte unchanged", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert(manifest.engines?.node === ">=24", "MM must require Node >=24 because it directly owns the pinned Igor RPC process.");
    execNpm(["run", "igor:check:corpus"], { cwd: root, stdio: "pipe" });
  });

  step("U7 TypeScript client and vendored Igor satisfy the canonical RPC corpus", () => {
    execFileSync(process.execPath, ["scripts/verify-igor-rpc-compatibility.mjs"], {
      cwd: root,
      stdio: "pipe",
      timeout: 60_000,
    });
  });

  step("R22-T01 pack dry-run includes runnable bins and excludes repository-only content", () => {
    const output = execNpm(["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    // npm <=11 emits an array; npm 12 emits a package-name keyed object.
    const parsed = JSON.parse(output);
    const packs = Array.isArray(parsed) ? parsed : Object.values(parsed);
    assert(packs.length === 1, "Pack must describe exactly one package.");
    const [pack] = packs;
    const paths = new Set(pack.files.map((file) => file.path));
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

    assert(manifest.private === true, "private: true must remain the publish guard.");
    for (const binPath of Object.values(manifest.bin)) {
      const path = binPath.replace(/^\.\//, "");
      assert(paths.has(path), `Pack must contain bin target ${path}.`);
    }
    assert(paths.has("hooks/hooks.json"), "Pack must include the hook integration.");
    assert(paths.has("integrations/opencode/plugin.ts"), "Pack must include the OpenCode integration.");
    assert(![...paths].some((path) => /^(docs|data[^/]*|\.relay|scripts)\//.test(path)), "Pack must exclude docs/, data*/, .relay/, and scripts/.");
  });

  step("R18-T10 node:test lane: R18 regressions in test/**/*.test.mjs are discovered and green", () => {
    // R18+ regressions live in native node:test files (design plan §T10); this step keeps the
    // verify:offline user contract covering them. A partial discovery (naming-regression rename)
    // still exits 0, so assert the test-count floor — update it when adding/moving test files.
    const expectedFiles = [
      "dashboard-actions.test.mjs",
      "dashboard.test.mjs",
      "evidence-ingest.test.mjs",
      "external-provider.test.mjs",
      "igor-client.test.mjs",
      "igor-protocol.test.mjs",
      "igor-provider.test.mjs",
      "learning-peer-extraction.test.mjs",
      "learning-peer-lifecycle.test.mjs",
      "learning-peer-recall.test.mjs",
      "learning-peer-wire-ingest.test.mjs",
      "llm-usage.test.mjs",
      "local-embed-provider.test.mjs",
      "local-embed-setup.test.mjs",
      "mcp-contract.test.mjs",
      "r18-t01-forbidden-paths.test.mjs",
      "r18-t05-opencode-plugin.test.mjs",
      "r18-t07-checkpoint-durability.test.mjs",
      "r18-t08-usage-labels.test.mjs",
      "r18-t09-yaml-scalar-caps.test.mjs",
      "r18-t11-pipeline-snapshot.test.mjs",
      "r20-t01-candidate-error-kinds.test.mjs",
      "recall-relevance-eval.test.mjs",
      "reject-candidate.test.mjs",
      "retrieval-eval.test.mjs",
      "retrieval-hybrid.test.mjs",
      "settings.test.mjs",
      "store-effects.test.mjs",
      "verify-harness.test.mjs"
    ];
    const actualFiles = readdirSync(join(root, "test")).filter((name) => name.endsWith(".test.mjs")).sort();
    assertExactManifest(actualFiles, expectedFiles, "native test files");
    let out;
    try {
      out = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "test/*.test.mjs"], { cwd: root, encoding: "utf8", env: sanitizedEnv(), timeout: 120_000 });
    } catch (error) {
      throw new Error(`node:test lane failed:\n${error.stdout ?? ""}\n${error.stderr ?? ""}`);
    }
    const tests = Number(/^# tests (\d+)$/m.exec(out)?.[1] ?? 0);
    assert(tests >= expectedFiles.length, `node:test discovery must execute at least one test per file (ran ${tests}).`);
  });

  await stepAsync("A7-T05 MCP schemas: empty failure rejected, status enum, caps, offset, repoDir", async () => {
    const { z } = await import("zod");
    const { failureInputSchema, memoryInputSchema, finishStatusValues, hasFailureContent } =
      await import(pathToFileURL(join(root, "dist", "schemas.js")));

    // empty record_failure is refused (would otherwise fabricate a placeholder failure memory).
    assert(!hasFailureContent({}), "Empty failure input must be rejected.");
    assert(hasFailureContent({ symptom: "x" }), "A failure with a symptom must be accepted.");

    // finish_task status enum dropped "active" (which re-opens a half-finished session).
    assert(!finishStatusValues.includes("active"), "finish_task status must not accept 'active'.");
    assert(finishStatusValues.includes("completed"), "finish_task status must accept 'completed'.");

    const memory = z.object(memoryInputSchema);
    // oversized free text is capped; content is the one larger field (16k), others 4k.
    assert(!memory.safeParse({ title: "t", content: "a".repeat(16001) }).success, "content over 16k must be rejected.");
    assert(memory.safeParse({ title: "t", content: "a".repeat(16000) }).success, "content at 16k must be accepted.");
    assert(!memory.safeParse({ title: "a".repeat(201) }).success, "title over 200 must be rejected.");
    // occurredAt accepts a UTC-offset ISO timestamp (default datetime() rejects offsets).
    assert(memory.safeParse({ title: "t", occurredAt: "2026-01-01T00:00:00+09:00" }).success, "offset datetime must be accepted.");

    const failure = z.object(failureInputSchema);
    // repoDir was silently stripped before; it must now survive parsing.
    const parsed = failure.safeParse({ symptom: "x", repoDir: "/tmp/repo" });
    assert(parsed.success && parsed.data.repoDir === "/tmp/repo", "record_failure must preserve repoDir.");
  });

  await stepAsync("config validates hook mode against off|raw|smart", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const original = process.env.SELF_IMPROVE_HOOK_MODE;
    try {
      // S8: unknown values fall back to smart, valid values are honored, absence defaults to smart.
      process.env.SELF_IMPROVE_HOOK_MODE = "smrat";
      assert(loadConfig().hookMode === "smart", "Unknown SELF_IMPROVE_HOOK_MODE must fall back to smart.");
      process.env.SELF_IMPROVE_HOOK_MODE = "off";
      assert(loadConfig().hookMode === "off", "Valid SELF_IMPROVE_HOOK_MODE must be honored.");
      delete process.env.SELF_IMPROVE_HOOK_MODE;
      assert(loadConfig().hookMode === "smart", "Absent SELF_IMPROVE_HOOK_MODE must default to smart.");
    } finally {
      if (original === undefined) delete process.env.SELF_IMPROVE_HOOK_MODE;
      else process.env.SELF_IMPROVE_HOOK_MODE = original;
    }
  });

  await stepAsync("config blocks non-loopback and malformed OLLAMA_HOST unless explicitly opted in (T2/P2)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const originalHost = process.env.OLLAMA_HOST;
    const originalOptIn = process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA;
    const originalWrite = process.stderr.write;
    let stderr = "";
    try {
      delete process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA;
      process.stderr.write = (chunk, ...args) => {
        stderr += String(chunk);
        return originalWrite.call(process.stderr, chunk, ...args);
      };

      // Loopback matrix: every loopback spelling passes with no boundary error.
      for (const host of ["http://localhost:11434", "http://127.0.0.1:11434", "http://[::1]:11434"]) {
        process.env.OLLAMA_HOST = host;
        const config = loadConfig();
        assert(config.ollamaHostError === undefined, `Loopback host ${host} must not raise a boundary error.`);
        assert(config.allowRemoteOllama === false, "Opt-in must default to false.");
      }

      // Non-loopback without opt-in → blocked with an actionable error naming the hostname and the opt-in var.
      process.env.OLLAMA_HOST = "http://10.0.0.5:11434";
      const blocked = loadConfig();
      assert(blocked.ollamaHost === "http://10.0.0.5:11434", "OLLAMA_HOST must still be resolved for diagnostics.");
      assert(typeof blocked.ollamaHostError === "string" && blocked.ollamaHostError.includes("10.0.0.5"), "Boundary error must name the hostname.");
      assert(blocked.ollamaHostError.includes("SELF_IMPROVE_ALLOW_REMOTE_OLLAMA"), "Boundary error must name the opt-in env var.");

      // P2 regression: a malformed OLLAMA_HOST used to bypass even the warning (parse-swallow). Now blocked.
      process.env.OLLAMA_HOST = "not a url";
      const malformed = loadConfig();
      assert(typeof malformed.ollamaHostError === "string" && malformed.ollamaHostError.includes("SELF_IMPROVE_ALLOW_REMOTE_OLLAMA"), "Malformed OLLAMA_HOST must be blocked, not silently allowed.");

      // Explicit opt-in lifts the block but keeps a loud stderr warning naming the host.
      process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA = "true";
      process.env.OLLAMA_HOST = "http://10.0.0.5:11434";
      const optedIn = loadConfig();
      assert(optedIn.ollamaHostError === undefined, "Opt-in must lift the boundary block.");
      assert(optedIn.allowRemoteOllama === true, "Opt-in state must be exposed on the config.");
      assert(stderr.includes("10.0.0.5"), "Opted-in remote OLLAMA_HOST must still warn on stderr with the host.");
    } finally {
      process.stderr.write = originalWrite;
      if (originalHost === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = originalHost;
      if (originalOptIn === undefined) delete process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA;
      else process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA = originalOptIn;
    }
  });

  await stepAsync("ollama fetch layer refuses non-loopback hosts without opt-in, retryable (T2)", async () => {
    // Defense-in-depth behind the entry-point checks: even a caller that skipped loadConfig
    // enforcement must not open an outbound socket. Retryable so a drain hitting this never
    // poison-advances a window over a config mistake.
    const { embedText } = await import(pathToFileURL(join(root, "dist", "ollama.js")));
    const originalOptIn = process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA;
    try {
      delete process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA;
      let error;
      try {
        await embedText("http://10.0.0.5:11434", "nomic-embed-text", "boundary probe");
      } catch (e) {
        error = e;
      }
      assert(error, "embedText against a remote host must reject before fetching.");
      assert(String(error.message).includes("SELF_IMPROVE_ALLOW_REMOTE_OLLAMA"), `Fetch-layer boundary error must be actionable. Got: ${error.message}`);
      assert(error.retryable === true, "Boundary block must be retryable so drain windows are not poison-advanced.");
    } finally {
      if (originalOptIn === undefined) delete process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA;
      else process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA = originalOptIn;
    }
  });

  await stepAsync("MCP and drain CLI abort at startup on a blocked OLLAMA_HOST; hook fails open with a bounded log (T2)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-boundary-"));
    const env = sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir, OLLAMA_HOST: "http://10.0.0.5:11434", SELF_IMPROVE_HOOK_MODE: "smart" });

    // MCP server: actionable config error on stderr, exit 1, before serving anything.
    let mcpError;
    try {
      execFileSync("node", [join(root, "dist", "index.js")], { cwd: root, env, input: "", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 });
    } catch (e) {
      mcpError = e;
    }
    assert(mcpError && mcpError.status === 1, `MCP server must exit 1 on a blocked OLLAMA_HOST. Got: ${mcpError?.status}`);
    assert(String(mcpError.stderr).includes("SELF_IMPROVE_ALLOW_REMOTE_OLLAMA"), `MCP startup error must be actionable. Got:\n${mcpError.stderr}`);

    // drain CLI: same actionable abort.
    let drainError;
    try {
      execFileSync("node", [join(root, "dist", "drain.js")], { cwd: root, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 });
    } catch (e) {
      drainError = e;
    }
    assert(drainError && drainError.status === 1, `drain CLI must exit 1 on a blocked OLLAMA_HOST. Got: ${drainError?.status}`);
    assert(String(drainError.stderr).includes("SELF_IMPROVE_ALLOW_REMOTE_OLLAMA"), `drain startup error must be actionable. Got:\n${drainError.stderr}`);

    // Hook: never blocks the turn — silent stdout, exit 0, boundary error in the bounded hook-errors log.
    const out = execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
      cwd: root,
      env,
      input: JSON.stringify({ prompt: "anything at all", cwd: dataDir }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    });
    assert(out === "", `Hook must stay silent on stdout when the boundary blocks. Got:\n${out}`);
    const errLog = readFileSync(join(dataDir, "hook-errors.jsonl"), "utf8");
    assert(errLog.includes("OllamaBoundary") && errLog.includes("SELF_IMPROVE_ALLOW_REMOTE_OLLAMA"), `hook-errors.jsonl must record the boundary error. Got:\n${errLog}`);
  });

  await stepAsync("event-log retention cap is env-overridable, default 5000 (C4)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const original = process.env.SELF_IMPROVE_EVENT_LOG_CAP;
    try {
      delete process.env.SELF_IMPROVE_EVENT_LOG_CAP;
      assert(loadConfig().eventLogCap === 5000, "Absent SELF_IMPROVE_EVENT_LOG_CAP must default to 5000.");
      process.env.SELF_IMPROVE_EVENT_LOG_CAP = "12";
      assert(loadConfig().eventLogCap === 12, "SELF_IMPROVE_EVENT_LOG_CAP must be honored.");
      process.env.SELF_IMPROVE_EVENT_LOG_CAP = "0";
      assert(loadConfig().eventLogCap === 5000, "A non-positive SELF_IMPROVE_EVENT_LOG_CAP must fall back to 5000.");
      process.env.SELF_IMPROVE_EVENT_LOG_CAP = "not-a-number";
      assert(loadConfig().eventLogCap === 5000, "A non-numeric SELF_IMPROVE_EVENT_LOG_CAP must fall back to 5000.");
    } finally {
      if (original === undefined) delete process.env.SELF_IMPROVE_EVENT_LOG_CAP;
      else process.env.SELF_IMPROVE_EVENT_LOG_CAP = original;
    }
  });

  await stepAsync("context/echo TTL is env-overridable, default 7 days (R7-E2)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const original = process.env.SELF_IMPROVE_ECHO_TTL_MS;
    const week = 7 * 24 * 60 * 60 * 1000;
    try {
      delete process.env.SELF_IMPROVE_ECHO_TTL_MS;
      assert(loadConfig().echoTtlMs === week, "Absent SELF_IMPROVE_ECHO_TTL_MS must default to 7 days.");
      process.env.SELF_IMPROVE_ECHO_TTL_MS = "1000";
      assert(loadConfig().echoTtlMs === 1000, "SELF_IMPROVE_ECHO_TTL_MS must be honored.");
      process.env.SELF_IMPROVE_ECHO_TTL_MS = "0";
      assert(loadConfig().echoTtlMs === 0, "A zero SELF_IMPROVE_ECHO_TTL_MS must be honored (immediate sweep).");
      process.env.SELF_IMPROVE_ECHO_TTL_MS = "not-a-number";
      assert(loadConfig().echoTtlMs === week, "A non-numeric SELF_IMPROVE_ECHO_TTL_MS must fall back to 7 days.");
      process.env.SELF_IMPROVE_ECHO_TTL_MS = "-5";
      assert(loadConfig().echoTtlMs === week, "A negative SELF_IMPROVE_ECHO_TTL_MS must fall back to 7 days.");
    } finally {
      if (original === undefined) delete process.env.SELF_IMPROVE_ECHO_TTL_MS;
      else process.env.SELF_IMPROVE_ECHO_TTL_MS = original;
    }
  });

  await stepAsync("extraction context budget is env-overridable, default 8192, min 2048 (R9)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const original = process.env.SELF_IMPROVE_EXTRACT_CTX;
    try {
      delete process.env.SELF_IMPROVE_EXTRACT_CTX;
      assert(loadConfig().extractCtx === 8192, "Absent SELF_IMPROVE_EXTRACT_CTX must default to 8192.");
      process.env.SELF_IMPROVE_EXTRACT_CTX = "16384";
      assert(loadConfig().extractCtx === 16384, "SELF_IMPROVE_EXTRACT_CTX must be honored.");
      process.env.SELF_IMPROVE_EXTRACT_CTX = "2048";
      assert(loadConfig().extractCtx === 2048, "The 2048 minimum must be honored exactly.");
      process.env.SELF_IMPROVE_EXTRACT_CTX = "1024";
      assert(loadConfig().extractCtx === 2048, "A below-minimum SELF_IMPROVE_EXTRACT_CTX must clamp to 2048, not jump to the default (A5-T04).");
      process.env.SELF_IMPROVE_EXTRACT_CTX = "not-a-number";
      assert(loadConfig().extractCtx === 8192, "A non-numeric SELF_IMPROVE_EXTRACT_CTX must fall back to 8192.");
    } finally {
      if (original === undefined) delete process.env.SELF_IMPROVE_EXTRACT_CTX;
      else process.env.SELF_IMPROVE_EXTRACT_CTX = original;
    }
  });

  await stepAsync("numeric env out of range warns, minScore range-checks, budgets clamp (A5-T04)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const originalMin = process.env.SELF_IMPROVE_MIN_SCORE;
    const originalBudget = process.env.SELF_IMPROVE_DRAIN_BUDGET;
    const originalWrite = process.stderr.write;
    let stderr = "";
    process.stderr.write = (chunk, ...args) => {
      stderr += String(chunk);
      return originalWrite.call(process.stderr, chunk, ...args);
    };
    try {
      delete process.env.SELF_IMPROVE_MIN_SCORE;
      assert(loadConfig().minScore === 0.25, "Absent SELF_IMPROVE_MIN_SCORE must default to 0.25.");
      process.env.SELF_IMPROVE_MIN_SCORE = "0.4";
      assert(loadConfig().minScore === 0.4, "An in-range SELF_IMPROVE_MIN_SCORE must be honored.");
      stderr = "";
      process.env.SELF_IMPROVE_MIN_SCORE = "25";
      assert(loadConfig().minScore === 0.25, "An out-of-range SELF_IMPROVE_MIN_SCORE must fall back, not silently disable recall.");
      assert(stderr.includes("SELF_IMPROVE_MIN_SCORE") && stderr.includes("25"), "A rejected numeric env must warn with its name and raw value.");
      delete process.env.SELF_IMPROVE_MIN_SCORE;
      // drainBudget below its minimum clamps to 1, same direction as extractCtx (not a jump to the default).
      process.env.SELF_IMPROVE_DRAIN_BUDGET = "0";
      assert(loadConfig().drainBudget === 1, "A below-minimum SELF_IMPROVE_DRAIN_BUDGET must clamp to 1.");
      process.env.SELF_IMPROVE_DRAIN_BUDGET = "not-a-number";
      assert(loadConfig().drainBudget === 8, "A non-numeric SELF_IMPROVE_DRAIN_BUDGET must fall back to the default (8, R19-T02).");
      // R19-T04: backlog warning threshold defaults to 2000 and is env-configurable.
      assert(loadConfig().eventBacklogWarn === 2000, "eventBacklogWarn must default to 2000.");
      process.env.SELF_IMPROVE_EVENT_BACKLOG_WARN = "500";
      assert(loadConfig().eventBacklogWarn === 500, "SELF_IMPROVE_EVENT_BACKLOG_WARN must override the backlog warning threshold.");
      delete process.env.SELF_IMPROVE_EVENT_BACKLOG_WARN;
    } finally {
      process.stderr.write = originalWrite;
      if (originalMin === undefined) delete process.env.SELF_IMPROVE_MIN_SCORE;
      else process.env.SELF_IMPROVE_MIN_SCORE = originalMin;
      if (originalBudget === undefined) delete process.env.SELF_IMPROVE_DRAIN_BUDGET;
      else process.env.SELF_IMPROVE_DRAIN_BUDGET = originalBudget;
      delete process.env.SELF_IMPROVE_EVENT_BACKLOG_WARN;
    }
  });

  await stepAsync("token estimator is monotonic and CJK-conservative (R9)", async () => {
    const { estimateTokens } = await import(pathToFileURL(join(root, "dist", "extraction.js")));
    assert(estimateTokens("") === 0, "Empty text estimates zero tokens.");
    // Monotonicity: appending characters never lowers the estimate.
    let prev = -1;
    for (const text of ["a", "ab", "abcde", "a".repeat(100), "a".repeat(1000)]) {
      const t = estimateTokens(text);
      assert(t >= prev, "Token estimate must be monotonic in length.");
      prev = t;
    }
    // CJK-conservative: chars/2.5 stays well above the English chars/4 heuristic, so a Korean-heavy
    // window is never under-sized into silent truncation.
    const korean = "메모리 컨텍스트 예산".repeat(50);
    assert(estimateTokens(korean) >= Math.ceil(korean.length / 2.5), "Estimate must use the chars/2.5 conservative constant.");
    assert(estimateTokens(korean) > Math.ceil(korean.length / 4), "Conservative estimate must exceed the English chars/4 heuristic.");
  });

  await stepAsync("oversized window trims oldest-first with a loud omission note (R9)", async () => {
    const { trimEventWindow, estimateTokens } = await import(pathToFileURL(join(root, "dist", "extraction.js")));
    // A synthetic window far exceeding a tiny budget: 60 Korean-heavy events, ids e0..e59 (oldest→newest).
    const events = Array.from({ length: 60 }, (_, i) => ({ id: `e${i}`, payload: { prompt: "긴 한국어 이벤트 본문 ".repeat(20) } }));
    const buildPrompt = (window, dropped) =>
      [dropped > 0 ? `[${dropped} older events omitted to fit the context budget]` : "", JSON.stringify(window)].filter(Boolean).join("\n");
    const budget = 512; // mirrors SELF_IMPROVE_EXTRACT_CTX=2048 − RESPONSE_RESERVE(1536)
    const { window, dropped } = trimEventWindow(events, budget, buildPrompt);
    assert(dropped > 0, "An oversized window must drop older events.");
    assert(window.length === events.length - dropped, "Kept window plus dropped count must equal the input size.");
    // Oldest-first: the kept window is the newest suffix, so it ends at the newest event.
    assert(window[0].id === `e${dropped}` && window.at(-1).id === "e59", "Trim must keep the newest suffix (oldest dropped first).");
    // The prompt states the omission explicitly, and the kept prompt fits the budget (unless it is the
    // single-event floor, which is kept regardless so extraction never fails).
    const prompt = buildPrompt(window, dropped);
    assert(prompt.includes(`[${dropped} older events omitted to fit the context budget]`), "Trimmed prompt must carry the loud omission note.");
    assert(window.length === 1 || estimateTokens(prompt) <= budget, "A multi-event kept window must fit the budget.");
    // eventIds derive from the kept window only — no id points at an omitted (older) event.
    const eventIds = window.map((e) => e.id);
    assert(eventIds.length === window.length && !eventIds.includes("e0"), "Evidence eventIds must reference only included events.");
  });

  await stepAsync("a single event larger than the budget is kept, not dropped to empty (R9)", async () => {
    const { trimEventWindow } = await import(pathToFileURL(join(root, "dist", "extraction.js")));
    const events = [{ id: "only", payload: { prompt: "거대한 이벤트 ".repeat(500) } }];
    const { window, dropped } = trimEventWindow(events, 8, (w) => JSON.stringify(w));
    assert(window.length === 1 && window[0].id === "only", "The single newest event must be kept even if it overflows.");
    assert(dropped === 0, "A single-event window drops nothing.");
  });

  await stepAsync("value-aware trim preserves the user prompt and drops tool events first (A3-T04)", async () => {
    const { trimEventWindow } = await import(pathToFileURL(join(root, "dist", "extraction.js")));
    // The user prompt is the OLDEST event; the rest are multi-KB tool_response events (28:1 shape).
    const prompt = { id: "prompt", event: "UserPromptSubmit", payload: { prompt: "the user's actual durable intent" } };
    const tools = Array.from({ length: 20 }, (_, i) => ({ id: `tool${i}`, event: "PostToolUse", payload: { tool_response: { truncated: true, preview: "x".repeat(900) } } }));
    const events = [prompt, ...tools];
    const buildPrompt = (window, dropped) =>
      [dropped > 0 ? `[${dropped} older events omitted to fit the context budget]` : "", JSON.stringify(window)].filter(Boolean).join("\n");
    const budget = 256;
    const { window, dropped } = trimEventWindow(events, budget, buildPrompt);
    assert(dropped > 0, "A tool-heavy oversized window must drop events.");
    assert(window.some((e) => e.id === "prompt"), "Oldest-first trim would evict the prompt; value-aware trim must keep it.");
    assert(window.every((e) => e.id === "prompt" || e.id.startsWith("tool")), "Kept events are the prompt plus surviving tool events.");
  });

  await stepAsync("LLM candidate output is capped to CANDIDATE_CAP (A3-T04)", async () => {
    const { normalizeCandidates, CANDIDATE_CAP } = await import(pathToFileURL(join(root, "dist", "extraction.js")));
    assert(CANDIDATE_CAP === 10, "Candidate cap is 10.");
    const output = { candidates: Array.from({ length: 30 }, (_, i) => ({ title: `t${i}`, summary: `s${i}`, futureUse: "u", evidence: "e" })) };
    const metadata = { checkpointId: "cp", eventIds: ["ev"], windowStart: "", windowEnd: "", model: "m", project: "p", harness: "h" };
    const candidates = normalizeCandidates(output, metadata);
    assert(candidates.length === CANDIDATE_CAP, `A 30-candidate LLM response must cap to ${CANDIDATE_CAP}, got ${candidates.length}.`);
  });

  await stepAsync("extraction prompt lists every memoryKind (A7-T03: derived, not hardcoded)", async () => {
    const { candidatePrompt } = await import(pathToFileURL(join(root, "dist", "extraction.js")));
    const { memoryKinds } = await import(pathToFileURL(join(root, "dist", "types.js")));
    const prompt = candidatePrompt([{ event: "Stop" }]);
    // The kind alternation must be derived from memoryKinds so the classifier and the prompt can't drift
    // (project/user/session were the silently-unlisted kinds before the fix).
    assert(prompt.includes(`"kind":"${memoryKinds.join("|")}"`), "Prompt kind alternation must equal memoryKinds.join('|').");
    for (const kind of memoryKinds) assert(prompt.includes(kind), `Prompt must list kind '${kind}'.`);
  });

  await stepAsync("echo-file parser tolerates whitespace and blank lines (R7-E2)", async () => {
    const { parseEchoIds } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    // One id per line, trimmed; blank/whitespace-only lines dropped; CRLF tolerated. Unknown ids survive
    // parsing (the drain's intersection against injected evidence is what rejects them).
    assert(JSON.stringify(parseEchoIds("  mem-a  \r\nmem-b\n\n   \nmem-c\n")) === JSON.stringify(["mem-a", "mem-b", "mem-c"]), "Parser must trim ids and drop blank lines.");
    assert(JSON.stringify(parseEchoIds("")) === JSON.stringify([]), "An empty echo file must parse to no ids.");
    assert(JSON.stringify(parseEchoIds("   \n\t\n")) === JSON.stringify([]), "A whitespace-only echo file must parse to no ids.");
  });

  await stepAsync("text helpers are deterministic", async () => {
    const { slugify, normalizeTags, memorySearchText } = await import(pathToFileURL(join(root, "dist", "text.js")));
    assert(slugify("Prefer Lifecycle Hooks!") === "prefer-lifecycle-hooks", "slugify must lowercase, strip punctuation, and dash-join.");
    assert(slugify("###") === "memory", "slugify must fall back to 'memory' for empty results.");
    assert(JSON.stringify(normalizeTags(["#B", "a", "A", " b "])) === JSON.stringify(["a", "b"]), "normalizeTags must strip #, lowercase, dedupe, and sort.");
    assert(memorySearchText({ title: "T", tags: ["x"] }).includes("Title: T"), "memorySearchText must include the title.");
    // A4-T08: no fixed scaffold — empty semantic fields emit NO line, and Importance/Kind/Project/Harness
    // are gone entirely (Importance is double-counted by boostFactor; the rest are filters, not meaning).
    const sparse = memorySearchText({ title: "T", tags: ["x"] });
    assert(!/^(Summary|Content|Context|Lesson|Action):/m.test(sparse), `Empty semantic fields must emit no labelled line. Got:\n${sparse}`);
    assert(!/Importance:|Kind:|Project:|Harness:|Evidence:/.test(sparse), `Removed scaffold fields must not appear. Got:\n${sparse}`);
    const filled = memorySearchText({ title: "T", summary: "s", content: "c", importance: "critical" });
    assert(filled.includes("Summary: s") && filled.includes("Content: c") && !filled.includes("Importance:"), `Filled fields render; importance still excluded. Got:\n${filled}`);
  });

  await stepAsync("list_candidates renders actionable review entries (C3)", async () => {
    const { formatCandidateReview } = await import(pathToFileURL(join(root, "dist", "text.js")));
    const base = {
      title: "Prefer lazy drain", summary: "Drain derivation lazily.", kind: "insight", project: "alpha",
      harness: "codex", futureUse: "Use when wiring the pipeline.", stability: "high", confidence: "high",
      specificity: "specific", ephemeral: false,
      evidence: { text: "e", checkpointId: "c", eventIds: [], windowStart: "", windowEnd: "" },
      extractedAt: "2026-06-30T00:00:00.000Z", extractorModel: "m"
    };

    // Gate-failed candidate (no memoryId): the review must offer the exact accept_candidate call.
    const failed = formatCandidateReview({ ...base, id: "candidate-1", state: "candidate" });
    assert(failed.includes("memoryId: (none — gate-failed)"), "Gate-failed entry must surface its missing memoryId.");
    assert(failed.includes('accept_candidate { "candidateId": "candidate-1"'), "Gate-failed entry must offer the exact accept_candidate call (C3).");

    // Validated candidate (memory-backed): the review must give the exact promote_memory call.
    const validated = formatCandidateReview({ ...base, id: "candidate-2", state: "validated", memoryId: "mem-42" });
    assert(validated.includes("memoryId: mem-42"), "Validated entry must include its memoryId (C3).");
    assert(validated.includes('promote_memory { "id": "mem-42"'), "Validated entry must give the exact promote_memory call (C3).");
  });

  await stepAsync("cosine similarity is bounded and correct", async () => {
    const { cosineSimilarity } = await import(pathToFileURL(join(root, "dist", "math.js")));
    assert(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-9, "Identical vectors must score 1.");
    assert(cosineSimilarity([1, 0], [0, 1]) === 0, "Orthogonal vectors must score 0.");
    assert(cosineSimilarity([0, 0], [1, 1]) === 0, "Zero-norm vectors must score 0, not NaN.");
    // A7-T08: dimension mismatch must score 0, not silently truncate to the shorter vector.
    assert(cosineSimilarity([1, 0, 0], [1, 0]) === 0, "Dimension-mismatched vectors must score 0.");
  });

  await stepAsync("graph build and expansion are deterministic", async () => {
    const { buildMemoryGraph, expandFromGraph } = await import(pathToFileURL(join(root, "dist", "graph.js")));
    const a = memoryTemplate({ id: "a", title: "A", kind: "workflow", tags: ["shared"], related: ["b"] });
    const b = memoryTemplate({ id: "b", title: "B", kind: "insight", tags: ["shared"] });
    const graph = buildMemoryGraph([a, b]);
    assert(graph.nodes.some((node) => node.id === "a" && node.type === "agent-memory"), "Graph must have an agent-memory node.");
    assert(graph.links.some((edge) => edge.relation === "IS_KIND" && edge.confidence === "EXTRACTED"), "Graph must have an IS_KIND edge.");
    assert(graph.links.some((edge) => edge.relation === "TAGGED" && edge.confidence_score === 1), "Graph must have a TAGGED edge.");
    assert(graph.links.some((edge) => edge.relation === "RELATED_TO" && edge.confidence === "INFERRED"), "Graph must have a RELATED_TO edge between existing memories.");
    // Two-hop expansion via the shared tag: A -[TAGGED]-> tag:shared -[TAGGED]-> B.
    const expansion = expandFromGraph([a, b], [{ memory: a, score: 1 }]);
    assert(expansion.some((item) => item.memory.id === "b"), "Expansion must reach B through the shared tag.");
    assert(expansion.every((item) => item.memory.id !== "a"), "Expansion must not return the seed itself.");
  });

  await stepAsync("graph expansion skips hub nodes (Q2)", async () => {
    const { expandFromGraph } = await import(pathToFileURL(join(root, "dist", "graph.js")));

    // Two memories share only their kind and harness — both are hub node types, so expansion must
    // NOT connect them (routing through `kind:`/`harness:` relates everything of a type).
    const k1 = memoryTemplate({ id: "k1", title: "K1", kind: "insight", harness: "codex", tags: [], project: "p1" });
    const k2 = memoryTemplate({ id: "k2", title: "K2", kind: "insight", harness: "codex", tags: [], project: "p2" });
    const viaHub = expandFromGraph([k1, k2], [{ memory: k1, score: 1 }]);
    assert(!viaHub.some((item) => item.memory.id === "k2"), "Expansion must not route through kind:/harness: hubs (Q2).");

    // Control: a non-hub `tag:` pivot still connects two otherwise-unrelated memories.
    const t1 = memoryTemplate({ id: "t1", title: "T1", kind: "workflow", harness: "h1", project: "pa", tags: ["shared"] });
    const t2 = memoryTemplate({ id: "t2", title: "T2", kind: "fact", harness: "h2", project: "pb", tags: ["shared"] });
    const viaTag = expandFromGraph([t1, t2], [{ memory: t1, score: 1 }]);
    assert(viaTag.some((item) => item.memory.id === "t2"), "Non-hub tag pivots must still expand (Q2).");

    // Degree boundary is exactly > 20. A tag shared by 20 memories (degree 20) is NOT a hub — it
    // still expands; a tag shared by 21 (degree 21) IS a hub and is skipped. Distinct kind/harness/
    // project per memory keeps the shared tag as the only non-hub connecting pivot.
    const shared = (count, tag) =>
      Array.from({ length: count }, (_, i) => memoryTemplate({ id: `${tag}-${i}`, title: `${tag}-${i}`, kind: "decision", harness: `h-${tag}-${i}`, project: `p-${tag}-${i}`, tags: [tag] }));
    const atBoundary = shared(20, "deg20");
    assert(expandFromGraph(atBoundary, [{ memory: atBoundary[0], score: 1 }]).length > 0, "A node with degree == 20 must not be treated as a hub (Q2 boundary).");
    const overBoundary = shared(21, "deg21");
    assert(expandFromGraph(overBoundary, [{ memory: overBoundary[0], score: 1 }]).length === 0, "A node with degree > 20 must be skipped as a hub (Q2 boundary).");
  });

}
