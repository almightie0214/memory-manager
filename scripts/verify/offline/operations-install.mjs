// verify:offline — the fast gate (B9). Build + deterministic store/config/text/graph checks with
// NO Ollama dependency (no live daemon, no mock http server). `verify` stays the integration gate;
// this is the subset a pure store/config/text/graph change can run first. Every op used here
// (loadConfig, pure text/math/graph fns, store.appendRawEvent(success)/list/transitionMemory)
// avoids embedText/generateJson, so no Ollama is reached.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeStore, root } from "../../verify-lib.mjs";

export const expectedSteps = [
  "installer keeps MCP server and hook on one store (R7-T04)",
  "installer passes through the tuning vars and warns on hook-invisible overrides (A5-T03)",
  "installer swaps in staged install atomically and rolls back on failure (A5-T01)",
  "installer bakes the extract model and flags a missing one (R7-T06)",
  "installer recovers a corrupt marketplace.json instead of crashing (A5-T02)",
  "McpRecall recall log: shape, query sanitization, zero-result, fail-open (R8-O1)"
];

export async function runSuite({ helpers, input }) {
  const { assert, assertRejects, mkdtempSync, step, stepAsync } = helpers;

  await stepAsync("installer keeps MCP server and hook on one store (R7-T04)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const { resolveInstallEnv } = await import(pathToFileURL(join(root, "scripts", "install-codex-plugin.mjs")));

    // The installer bakes env into `.mcp.json` for the MCP server; the hook command carries NO env.
    // If the baked env names a dataDir the env-less hook can't see, the server (drain/memory) and the
    // hook (events/recall) write to DIFFERENT stores — drain never sees the hook's events and the
    // whole pipeline dies silently. Both sides must resolve to the same store.
    const saved = process.env.MEMORY_MANAGER_DATA_DIR;
    try {
      // Default install: no ambient override. server env = ambient + baked mcpEnv (truthy values
      // only, matching writeMcpConfig's filter); hook env = ambient only (installer bakes nothing).
      delete process.env.MEMORY_MANAGER_DATA_DIR;
      const mcpEnv = resolveInstallEnv(process.env);
      if (mcpEnv.MEMORY_MANAGER_DATA_DIR) process.env.MEMORY_MANAGER_DATA_DIR = mcpEnv.MEMORY_MANAGER_DATA_DIR;
      const serverDataDir = loadConfig().dataDir;
      delete process.env.MEMORY_MANAGER_DATA_DIR;
      const hookDataDir = loadConfig().dataDir;
      assert(serverDataDir === hookDataDir, `Installer must keep server and hook on one store. server=${serverDataDir} hook=${hookDataDir}`);

      // Behavioral smoke (acceptance): with an explicit override both sides resolve to it, so an event
      // the hook appends is observable by the server from the same dataDir. Uses a tmp dir so the
      // default-store convergence above never has to write into the real home store.
      const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-installer-store-"));
      process.env.MEMORY_MANAGER_DATA_DIR = dataDir;
      const overrideEnv = resolveInstallEnv(process.env);
      assert(overrideEnv.MEMORY_MANAGER_DATA_DIR === dataDir, "An explicit MEMORY_MANAGER_DATA_DIR must be propagated to the MCP server env.");
      if (overrideEnv.MEMORY_MANAGER_DATA_DIR) process.env.MEMORY_MANAGER_DATA_DIR = overrideEnv.MEMORY_MANAGER_DATA_DIR;
      const serverOverrideDir = loadConfig().dataDir; // MCP server sees the baked override
      const hookStore = await makeStore(dataDir); // stands in for the hook, on the shared dataDir
      await hookStore.appendRawEvent({ id: "installer-smoke-1", event: "PostToolUse", receivedAt: "2026-06-30T00:00:00.000Z", payload: { status: "success" } });
      assert(readFileSync(join(serverOverrideDir, "hook-events.jsonl"), "utf8").includes('"installer-smoke-1"'), "The server must observe a hook-appended event from the shared dataDir (R7-T04).");
    } finally {
      if (saved === undefined) delete process.env.MEMORY_MANAGER_DATA_DIR;
      else process.env.MEMORY_MANAGER_DATA_DIR = saved;
    }
  });

  await stepAsync("installer passes through the tuning vars and warns on hook-invisible overrides (A5-T03)", async () => {
    const { resolveInstallEnv, hookSplitRiskVars } = await import(pathToFileURL(join(root, "scripts", "install-codex-plugin.mjs")));

    // The newer tuning vars are override-only pass-throughs (no baked default): absent → dropped
    // (so writeMcpConfig's truthy filter omits them and the server converges on loadConfig's default),
    // present → propagated verbatim to the MCP server env.
    const tuning = {
      SELF_IMPROVE_MIN_SCORE: "0.4",
      SELF_IMPROVE_KNOWLEDGE_MIN_SCORE: "0.6",
      SELF_IMPROVE_EVENT_LOG_CAP: "1000",
      SELF_IMPROVE_ECHO_TTL_MS: "60000",
      SELF_IMPROVE_EXTRACT_CTX: "4096",
      SELF_IMPROVE_DRAIN_BUDGET: "5",
      SELF_IMPROVE_KNOWLEDGE_EMBED_MS: "3000",
      SELF_IMPROVE_REPO_MEMORY_FOLDER: ".memory/custom"
    };
    const absent = resolveInstallEnv({});
    for (const name of Object.keys(tuning)) {
      assert(absent[name] === undefined, `Absent ${name} must be dropped (no baked default), not converted to a value.`);
    }
    const present = resolveInstallEnv(tuning);
    for (const [name, value] of Object.entries(tuning)) {
      assert(present[name] === value, `${name} override must be propagated to the MCP server env verbatim (got ${present[name]}).`);
    }

    // Parity: any hook-relevant var set to a non-default value at install time reaches the MCP server
    // (baked into .mcp.json) but NOT the env-less hook — a split-store unless the user made it a
    // persistent env. hookSplitRiskVars must flag exactly those overrides so the installer can warn.
    assert(hookSplitRiskVars({}).length === 0, "No overrides → no split-store risk to warn about.");
    const risky = hookSplitRiskVars({ MEMORY_MANAGER_DATA_DIR: "/tmp/custom-store", SELF_IMPROVE_MIN_SCORE: "0.4" });
    assert(risky.includes("MEMORY_MANAGER_DATA_DIR"), "An install-time dataDir override the hook can't see must be flagged.");
    assert(risky.includes("SELF_IMPROVE_MIN_SCORE"), "An install-time tuning override the hook can't see must be flagged.");
    // A var pinned to its own default is not a split risk — the env-less hook resolves the same value.
    assert(!hookSplitRiskVars({ OLLAMA_HOST: "http://localhost:11434" }).includes("OLLAMA_HOST"), "A var set to its default is not a split risk.");
    assert(hookSplitRiskVars({ OLLAMA_HOST: "http://10.0.0.5:11434" }).includes("OLLAMA_HOST"), "A non-default host override the hook can't see must be flagged.");
  });

  await stepAsync("installer swaps in staged install atomically and rolls back on failure (A5-T01)", async () => {
    const { swapIntoPlace } = await import(pathToFileURL(join(root, "scripts", "install-codex-plugin.mjs")));
    const base = mkdtempSync(join(tmpdir(), "verify-offline-installer-swap-"));

    // Fresh install (no existing dir): the staged dir lands at the final path.
    const fresh = join(base, "plugin-fresh");
    const stageFresh = join(base, "plugin-fresh.new");
    mkdirSync(stageFresh, { recursive: true });
    writeFileSync(join(stageFresh, "marker"), "new", "utf8");
    swapIntoPlace(stageFresh, fresh);
    assert(readFileSync(join(fresh, "marker"), "utf8") === "new", "Fresh install must land the staged dir at the final path.");
    assert(!existsSync(stageFresh), "Swap must consume the staged dir.");

    // Replace an existing install: the working dir is atomically replaced, no backup left behind.
    const existing = join(base, "plugin-existing");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "marker"), "orig", "utf8");
    const stageNew = join(base, "plugin-existing.new");
    mkdirSync(stageNew, { recursive: true });
    writeFileSync(join(stageNew, "marker"), "new", "utf8");
    swapIntoPlace(stageNew, existing);
    assert(readFileSync(join(existing, "marker"), "utf8") === "new", "Swap must replace the existing install with the staged one.");
    assert(!existsSync(`${existing}.old-${process.pid}`), "Swap must clean up the backup after a successful swap.");

    // Rollback: if the final rename fails (staged dir is missing), the working install is restored intact.
    const guarded = join(base, "plugin-guarded");
    mkdirSync(guarded, { recursive: true });
    writeFileSync(join(guarded, "marker"), "orig", "utf8");
    let threw = false;
    try {
      swapIntoPlace(join(base, "does-not-exist"), guarded);
    } catch {
      threw = true;
    }
    assert(threw, "A failed swap must throw rather than silently leave a half-install.");
    assert(existsSync(guarded) && readFileSync(join(guarded, "marker"), "utf8") === "orig", "A failed swap must roll the working install back intact.");
    rmSync(base, { recursive: true, force: true });
  });

  await stepAsync("installer bakes the extract model and flags a missing one (R7-T06)", async () => {
    const { resolveInstallEnv, extractModelPresent } = await import(pathToFileURL(join(root, "scripts", "install-codex-plugin.mjs")));

    // Passthrough: OLLAMA_EXTRACT_MODEL wins, then OLLAMA_MODEL, then the loadConfig default qwen3:8b.
    // The baked default MUST equal loadConfig()'s default or the env-less hook diverges (R7-T04).
    assert(resolveInstallEnv({}).OLLAMA_EXTRACT_MODEL === "qwen3:8b", "Absent extract-model env must bake the loadConfig default qwen3:8b.");
    assert(resolveInstallEnv({ OLLAMA_MODEL: "mistral" }).OLLAMA_EXTRACT_MODEL === "mistral", "OLLAMA_MODEL must be baked when OLLAMA_EXTRACT_MODEL is unset.");
    assert(resolveInstallEnv({ OLLAMA_EXTRACT_MODEL: "phi", OLLAMA_MODEL: "mistral" }).OLLAMA_EXTRACT_MODEL === "phi", "OLLAMA_EXTRACT_MODEL must take precedence over OLLAMA_MODEL.");

    // Presence check mirrors Ollama's own name resolution: a bare name means :latest, a tagged name is exact.
    // A false negative here is the dangerous case — it lets the silent 404 poison through — so the check
    // must NOT be lenient about a base-name-only match (e.g. only llama3.2:3b present, config wants bare).
    assert(extractModelPresent(["llama3.2:latest"], "llama3.2") === true, "A bare model name must match its :latest tag.");
    assert(extractModelPresent(["llama3.2:3b"], "llama3.2") === false, "A bare model name must NOT match a non-latest tag (would 404 at runtime).");
    assert(extractModelPresent(["llama3.2:3b"], "llama3.2:3b") === true, "An exact tagged name must match itself.");
    assert(extractModelPresent(["nomic-embed-text:latest"], "llama3.2") === false, "An unrelated installed model must not satisfy the check.");
    assert(extractModelPresent([], "llama3.2") === false, "No installed models must fail the presence check.");

    // The embed model is presence-checked with the SAME helper as the extract model; pin its default
    // so the check has a stable name to resolve (A5-T02 — a missing embed model kills recall entirely).
    assert(resolveInstallEnv({}).OLLAMA_EMBED_MODEL === "nomic-embed-text", "Absent embed-model env must bake the nomic-embed-text default.");
  });

  await stepAsync("installer recovers a corrupt marketplace.json instead of crashing (A5-T02)", async () => {
    const { writeMarketplace } = await import(pathToFileURL(join(root, "scripts", "install-codex-plugin.mjs")));
    const base = mkdtempSync(join(tmpdir(), "verify-offline-marketplace-"));
    const path = join(base, "marketplace.json");

    // A corrupt marketplace.json at the last install step must not crash the installer.
    writeFileSync(path, "{ this is : not json", "utf8");
    writeMarketplace(path, "self-improvement-memory"); // must not throw
    assert(existsSync(`${path}.bak`), "A corrupt marketplace.json must be backed up to .bak, not silently discarded.");
    assert(readFileSync(`${path}.bak`, "utf8") === "{ this is : not json", "The .bak must preserve the corrupt bytes verbatim.");
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    assert(Array.isArray(parsed.plugins) && parsed.plugins.some((p) => p.name === "self-improvement-memory"), "The regenerated marketplace must be valid JSON containing the plugin entry.");

    // A valid marketplace.json is preserved and updated in place (no spurious .bak).
    rmSync(`${path}.bak`, { force: true });
    writeMarketplace(path, "self-improvement-memory");
    assert(!existsSync(`${path}.bak`), "A valid marketplace.json must not be backed up.");
    rmSync(base, { recursive: true, force: true });
  });

  await stepAsync("McpRecall recall log: shape, query sanitization, zero-result, fail-open (R8-O1)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-mcprecall-"));
    const store = await makeStore(dataDir);

    // A normal recall log: distinct event name, tool, returned ids + scores, filters, sessionId.
    await store.logRecall({
      tool: "start_task",
      query: "wire the lazy drain",
      returnedMemoryIds: ["mem-a", "mem-b"],
      scores: [0.61, 0.43],
      filters: { project: "beta", harness: "codex", tags: [], kinds: [] },
      sessionId: "session-xyz",
      harness: "codex"
    });
    // A secret-shaped, over-long query must be masked + size-capped like a hook payload; zero results logged.
    const secretQuery = "export SECRET_KEY=supersecretvalue123 " + "x".repeat(5000);
    await store.logRecall({ tool: "recall", query: secretQuery, returnedMemoryIds: [], scores: [], filters: { project: "beta" }, harness: "codex" });

    const lines = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert(lines.length === 2, `Each logRecall call must append exactly one event. Got: ${lines.length}`);
    assert(lines.every((e) => e.event === "McpRecall"), "Recall log event name must be McpRecall (not MemoryInjection — structurally out of the credit path).");
    const first = lines[0];
    assert(first.tool === "start_task" && first.sessionId === "session-xyz", "start_task recall log must carry tool + sessionId.");
    assert(JSON.stringify(first.returnedMemoryIds) === JSON.stringify(["mem-a", "mem-b"]) && JSON.stringify(first.scores) === JSON.stringify([0.61, 0.43]), "Recall log must record the returned ids + scores.");
    assert(first.filters.project === "beta" && first.harness === "codex" && typeof first.cwd === "string", "Recall log must record filters, harness, and server cwd.");
    assert(typeof first.id === "string", "Recall log event must get an id from the appendRawEvent path.");

    const second = lines[1];
    assert(JSON.stringify(second.returnedMemoryIds) === JSON.stringify([]), "A zero-result recall must still be logged (dead-recall rate metric).");
    assert(second.query.truncated === true, "An over-long query must be size-capped like a hook payload.");
    assert(!JSON.stringify(second.query).includes("supersecretvalue123"), "A secret-shaped query must be masked before persistence.");

    // A McpRecall event must not queue a checkpoint (it is not a checkpoint trigger).
    assert(!existsSync(join(dataDir, "checkpoints.jsonl")), "A McpRecall event must not queue a checkpoint.");

    // Fail-open: if appendRawEvent throws, logRecall must NOT throw and must log to candidate-errors.jsonl.
    store.appendRawEvent = async () => { throw new Error("append boom"); };
    await store.logRecall({ tool: "recall", query: "q", returnedMemoryIds: [], scores: [], filters: {}, harness: "codex" });
    const errs = readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8");
    assert(errs.includes("append boom") && errs.includes('"recallLog":"recall"'), "A recall-log write failure must be logged to candidate-errors.jsonl, not thrown (fail-open).");
  });

}
