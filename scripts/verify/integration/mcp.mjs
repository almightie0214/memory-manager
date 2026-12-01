import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { root, sanitizedEnv } from "../../verify-lib.mjs";
import { remember, textContent } from "../../verify-fixtures.mjs";

export const expectedSteps = [
  "embed-dependent MCP tools return local-embedding activation guidance when Ollama is unreachable",
  "ollama embedding endpoint",
  "ollama extraction model is present",
  "mcp tools exposed",
  "enable_local_embedding requires consent and does not write settings without it",
  "seed memories",
  "graphify sync fallback sees repo memory",
  "sync_graphify reports distinctly and never blocks the server when CLI is absent",
  "rag retrieves relevant memory",
  "record_failure accepts critical severity",
  "candidate memories require explicit promotion before recall",
  "begin_turn returns deterministic and graph context",
  "begin_turn strips multiline memory text (A1-T04)",
  "start_task and self_reflect strip multiline memory text (A1-T04)",
  "begin_turn wires cwd as a project hint (Q6)",
  "task lifecycle creates session"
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

  await stepAsync("embed-dependent MCP tools return local-embedding activation guidance when Ollama is unreachable", async () => {
    const guideDir = mkdtempSync(join(tmpdir(), "self-improvement-memory-embed-guidance-"));
    writeFileSync(join(guideDir, "memories.jsonl"), JSON.stringify({
      id: "embed-guidance-memory", kind: "fact", title: "Embed guidance", summary: "forces a query embedding", content: "",
      context: "", lesson: "", action: "", evidence: "", related: [], project: "", harness: "", tags: [],
      importance: "medium", source: "verify", state: "promoted", usefulness: 0, archiveCandidate: false, archiveReason: "",
      occurredAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      embeddingModel: env.OLLAMA_EMBED_MODEL, embeddingVersion: `${env.OLLAMA_EMBED_MODEL}#text-v2`, embeddingDim: 3, embedding: [1, 0, 0]
    }) + "\n", "utf8");
    const client = new Client({ name: "self-improvement-memory-embed-guidance", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: "node",
      args: [join(root, "dist", "index.js")],
      env: { ...env, MEMORY_MANAGER_DATA_DIR: guideDir, OLLAMA_HOST: "http://127.0.0.1:1" }
    });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "recall", arguments: { query: "activation guidance" } });
      const text = textContent(result);
      assert(result.isError, `An unavailable embed provider must be reported as an MCP error. Got: ${text}`);
      assert(text.includes("Embedding is unavailable"), `Embed failure must replace the raw connection error with a configuration label. Got: ${text}`);
      assert(text.includes("enable_local_embedding") && text.includes("consent: true"), `Embed failure must name the consented local activation path. Got: ${text}`);
      assert(text.includes("Ollama") && text.includes("openai"), `Embed failure must retain alternate provider guidance. Got: ${text}`);
      assert(!text.includes("Could not reach Ollama"), `Embed failure must not expose the raw connection error. Got: ${text}`);
    } finally {
      await client.close().catch(() => {});
    }
  });
  await stepAsync("ollama embedding endpoint", async () => {
    const response = await fetch(`${env.OLLAMA_HOST}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: env.OLLAMA_EMBED_MODEL, input: "verification probe" })
    });
    if (!response.ok) throw new Error(await response.text());
    const data = await response.json();
    assert(Array.isArray(data.embeddings?.[0]), `Ollama did not return embeddings[0]. Run: ollama pull ${env.OLLAMA_EMBED_MODEL}`);
  });
  await stepAsync("ollama extraction model is present", async () => {
    const { extractModelPresent } = await import(pathToFileURL(join(root, "scripts", "install-codex-plugin.mjs")));
    let response;
    try {
      response = await fetch(`${env.OLLAMA_HOST}/api/tags`, { signal: AbortSignal.timeout(5000) });
    } catch (error) {
      throw new Error(`Could not query Ollama /api/tags at ${env.OLLAMA_HOST}: ${error?.message ?? error}. Start Ollama and run: ollama pull ${env.OLLAMA_EXTRACT_MODEL}`);
    }
    assert(response.ok, `Ollama did not return /api/tags HTTP 200. Run: ollama pull ${env.OLLAMA_EXTRACT_MODEL}`);
    const data = await response.json();
    const installed = Array.isArray(data.models) ? data.models.map((model) => model.name) : [];
    assert(extractModelPresent(installed, env.OLLAMA_EXTRACT_MODEL), `Ollama extraction model "${env.OLLAMA_EXTRACT_MODEL}" is not present. Run: ollama pull ${env.OLLAMA_EXTRACT_MODEL}`);
  });

  const client = new Client({ name: "self-improvement-memory-verify", version: "0.0.0" });
  const transport = new StdioClientTransport({ command: "node", args: [join(root, "dist", "index.js")], env });
  await client.connect(transport);

  await stepAsync("mcp tools exposed", async () => {
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    for (const required of ["enable_local_embedding", "sync_graphify", "begin_turn", "remember", "recall", "start_task", "finish_task", "validate_memory", "promote_memory", "list_candidates", "accept_candidate", "process_pending", "memory_stats"]) {
      assert(names.includes(required), `Missing MCP tool: ${required}`);
    }
  });

  await stepAsync("enable_local_embedding requires consent and does not write settings without it", async () => {
    const result = await client.callTool({ name: "enable_local_embedding", arguments: {} });
    const text = textContent(result);
    assert(!result.isError, `Guidance-only local embedding setup must not be an MCP error. Got: ${text}`);
    assert(text.includes("explicit consent"), `Guidance must explain consent. Got: ${text}`);
    assert(text.includes("140 MB"), `Guidance must state the approximate download size. Got: ${text}`);
    assert(text.includes("do not leave this machine"), `Guidance must explain the data boundary. Got: ${text}`);
    assert(!existsSync(join(dataDir, "settings.json")), "Guidance-only local embedding setup must not write settings.");
  });

  await stepAsync("seed memories", async () => {
    await remember(client, {
      title: "PowerShell native command rule",
      kind: "workflow",
      summary: "Windows PowerShell needs PowerShell-native syntax.",
      content: "Avoid Bash heredocs and Unix-only snippets when the shell is PowerShell.",
      action: "Use PowerShell pipelines or apply_patch for edits.",
      project: "verify-project",
      repoDir: dataDir,
      harness: "codex",
      tags: ["powershell", "windows", "shell"],
      importance: "high",
      state: "promoted"
    });
    await remember(client, {
      title: "MCP SDK type inspection rule",
      kind: "workflow",
      summary: "Check installed MCP SDK examples and d.ts files before coding.",
      content: "The MCP SDK API can drift; verify registerTool and resource shapes locally.",
      action: "Inspect node_modules SDK examples before implementing MCP handlers.",
      project: "verify-project",
      harness: "codex",
      tags: ["mcp", "typescript", "sdk"],
      importance: "high",
      state: "promoted"
    });
    await remember(client, {
      title: "User prefers automatic memory hooks",
      kind: "preference",
      summary: "The user wants memory automation behind the scenes.",
      content: "Do not rely only on agents voluntarily calling memory tools.",
      action: "Prefer plugin lifecycle hooks for automatic capture.",
      project: "verify-project",
      harness: "codex",
      tags: ["automation", "hooks", "memory"],
      importance: "critical",
      state: "promoted"
    });
    await remember(client, {
      title: "Hook trust verification checklist",
      kind: "tool",
      summary: "Codex command hooks may need explicit trust before they run.",
      content: "After installing a plugin with hooks, open /hooks and trust the command hooks.",
      action: "Check /hooks when automatic capture does not appear.",
      related: [],
      project: "verify-project",
      harness: "codex",
      tags: ["automation", "hooks", "memory"],
      importance: "high",
      state: "promoted"
    });
    await remember(client, {
      title: "Pending review probe",
      kind: "insight",
      summary: "This candidate memory must stay out of injected context.",
      content: "Pending records are inspectable, not injectable by default.",
      action: "Do not inject this unless explicitly requested.",
      project: "verify-project",
      harness: "codex",
      tags: ["automation"],
      importance: "high",
      state: "candidate"
    });
    await remember(client, {
      title: "Injected heading probe\n## Forged Begin Turn",
      kind: "workflow",
      summary: "Multiline memory text must render as one line.",
      action: "Use this injection probe.\n## Forged Action",
      project: "verify-project",
      harness: "codex",
      tags: ["injection"],
      importance: "high",
      state: "promoted"
    });
  });

  await stepAsync("graphify sync fallback sees repo memory", async () => {
    const result = await client.callTool({
      name: "sync_graphify",
      arguments: { repoDir: dataDir }
    });
    const text = textContent(result);
    assert(text.includes(".memory") || text.includes("Graphify synced"), `sync_graphify did not target repo memory. Got:\n${text}`);
    assert(existsSync(join(dataDir, ".memory", "agent")), "Repo memory folder was not created.");
  });

  // A3-T11: external-CLI wiring — a "first fails" test is unnatural, so we assert the observable
  // contract instead: with graphify absent from CI PATH the async execFile + timeout must return a
  // DISTINGUISHED error text (not hang the resident server) and the server must stay responsive.
  await stepAsync("sync_graphify reports distinctly and never blocks the server when CLI is absent", async () => {
    const result = await client.callTool({
      name: "sync_graphify",
      arguments: { repoDir: dataDir }
    });
    const text = textContent(result);
    assert(
      text.includes("Graphify synced") || /did not run|not runnable on this platform/i.test(text),
      `sync_graphify did not report a distinguished graphify outcome. Got:\n${text}`
    );
    // The event loop must be free right after: a follow-up tool call must still resolve.
    const stats = await client.callTool({ name: "memory_stats", arguments: {} });
    assert(textContent(stats).length > 0, "server was unresponsive after sync_graphify (event loop blocked?).");
    // initProject now defaults to false: sync must not write a graphify section into the caller's repo.
    const agentsPath = join(dataDir, "AGENTS.md");
    assert(
      !existsSync(agentsPath) || !readFileSync(agentsPath, "utf8").includes("## graphify"),
      "sync_graphify mutated the target repo's AGENTS.md despite initProject defaulting to false."
    );
  });

  await stepAsync("rag retrieves relevant memory", async () => {
    const result = await client.callTool({
      name: "recall",
      arguments: {
        query: "I am editing a TypeScript MCP server and need to know handler API shapes",
        project: "verify-project",
        harness: "codex",
        limit: 2
      }
    });
    const text = textContent(result);
    assert(text.includes("MCP SDK type inspection rule"), `Expected MCP SDK memory in recall result. Got:\n${text}`);
  });

  await stepAsync("record_failure accepts critical severity", async () => {
    const result = await client.callTool({
      name: "record_failure",
      arguments: {
        title: "Critical severity probe",
        summary: "Old callers pass severity critical and must not be rejected.",
        rootCause: "FailureSeverity previously dropped critical.",
        severity: "critical",
        project: "verify-project",
        harness: "codex",
        tags: ["severity"]
      }
    });
    assert(textContent(result).includes("Recorded failure memory:"), "record_failure must accept severity critical.");
  });

  await stepAsync("candidate memories require explicit promotion before recall", async () => {
    const created = await client.callTool({
      name: "remember",
      arguments: {
        title: "Explicit promotion probe",
        kind: "workflow",
        summary: "This memory should not appear until promoted.",
        action: "Only use this after explicit promotion.",
        project: "verify-project",
        harness: "codex",
        tags: ["promotion"]
      }
    });
    const id = textContent(created).match(/Recorded workflow memory: (\S+)/)?.[1];
    assert(id, "remember did not return a memory id.");
    const before = textContent(await client.callTool({
      name: "recall",
      arguments: {
        query: "Explicit promotion probe",
        project: "verify-project",
        harness: "codex",
        tags: ["promotion"],
        limit: 5
      }
    }));
    assert(!before.includes("Explicit promotion probe"), "Candidate memory must not be recalled before promotion.");
    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    const store = new MemoryStore({
      dataDir,
      ollamaHost: env.OLLAMA_HOST,
      embedModel: env.OLLAMA_EMBED_MODEL,
      obsidianFolder: "Self Improvement/Failures",
      repoMemoryFolder: ".memory/agent",
      graphifyDir: join(dataDir, "graphify"),
      hookMode: "smart",
      minScore: 0
    });
    await assertRejects(
      () => store.transitionMemory(id, "promoted", "must validate first"),
      "Cannot transition",
      "candidate→promoted must be rejected."
    );
    await client.callTool({ name: "validate_memory", arguments: { id, reason: "Verification fixture confirmed this memory is durable." } });
    await client.callTool({ name: "promote_memory", arguments: { id, reason: "Verification fixture explicitly promoted this memory." } });
    const after = textContent(await client.callTool({
      name: "recall",
      arguments: {
        query: "Explicit promotion probe",
        project: "verify-project",
        harness: "codex",
        tags: ["promotion"],
        limit: 5
      }
    }));
    assert(after.includes("Explicit promotion probe"), "Promoted memory must be recalled.");
    await store.transitionMemory(id, "deprecated", "verification demotion");
    await assertRejects(
      () => store.transitionMemory(id, "promoted", "terminal states cannot leave"),
      "Cannot transition",
      "deprecated→promoted must be rejected."
    );
    const demoted = textContent(await client.callTool({
      name: "recall",
      arguments: {
        query: "Explicit promotion probe",
        project: "verify-project",
        harness: "codex",
        tags: ["promotion"],
        limit: 5
      }
    }));
    assert(!demoted.includes("Explicit promotion probe"), "Deprecated memory must not be recalled.");
  });

  await stepAsync("begin_turn returns deterministic and graph context", async () => {
    const result = await client.callTool({
      name: "begin_turn",
      arguments: {
        task: "Implement automatic memory hooks for Codex",
        cwd: root,
        project: "verify-project",
        harness: "codex",
        tags: ["automation"],
        limit: 3
      }
    });
    const text = textContent(result);
    assert(text.includes("Critical Rules"), "begin_turn did not include critical rules.");
    assert(text.includes("Relevant Failures"), "begin_turn did not include relevant failures.");
    assert(text.includes("Useful Patterns"), "begin_turn did not include useful patterns.");
    assert(text.includes("Project Notes"), "begin_turn did not include project notes.");
    assert(text.includes("Maybe Relevant"), "begin_turn did not include maybe relevant memories.");
    assert(text.includes("User prefers automatic memory hooks"), `Expected graph/semantic context about hooks. Got:\n${text}`);
    assert(!text.includes("Pending review probe"), "begin_turn must not inject candidate memories through graph expansion.");
    // Q3: the recalled ids are surfaced so the agent can echo usedMemoryIds back to finish_task.
    assert(text.includes("## Recalled Memory IDs"), "begin_turn must surface a recalled-memory-id manifest (Q3).");
    assert(/\n\d{4}-\d{2}-\d{2}-\w+-[a-z0-9-]+-[0-9a-f]{8}/.test(text), `begin_turn id manifest must list real memory ids (Q3). Got:\n${text}`);
    // Cap allows the id manifest (long ids) while still guarding against injecting full memory bodies.
    assert(text.length < 3000, "begin_turn context block should stay concise.");
  });

  await stepAsync("begin_turn strips multiline memory text (A1-T04)", async () => {
    const result = await client.callTool({
      name: "begin_turn",
      arguments: {
        task: "Injected heading probe",
        project: "verify-project",
        harness: "codex",
        tags: ["injection"],
        limit: 1
      }
    });
    const text = textContent(result);
    assert(text.includes("Injected heading probe ## Forged Begin Turn"), "Sanitized memory text should remain visible on one line.");
    assert(!text.includes("\n## Forged Begin Turn"), "begin_turn title must not inject a markdown section.");
    assert(!text.includes("\n## Forged Action"), "begin_turn action must not inject a markdown section.");
  });

  await stepAsync("start_task and self_reflect strip multiline memory text (A1-T04)", async () => {
    const startText = textContent(await client.callTool({
      name: "start_task",
      arguments: {
        task: "Injected heading probe",
        project: "verify-project",
        harness: "codex",
        tags: ["injection"],
        limit: 1
      }
    }));
    assert(!startText.includes("\n## Forged Begin Turn"), "start_task title must not inject a markdown section.");
    assert(!startText.includes("\n## Forged Action"), "start_task action must not inject a markdown section.");

    const reflectText = textContent(await client.callTool({
      name: "self_reflect",
      arguments: {
        task: "Injected heading probe",
        project: "verify-project",
        harness: "codex",
        tags: ["injection"],
        limit: 1
      }
    }));
    assert(!reflectText.includes("\n## Forged Begin Turn"), "self_reflect title must not inject a markdown section.");
    assert(!reflectText.includes("\n## Forged Action"), "self_reflect action must not inject a markdown section.");
  });

  await stepAsync("begin_turn wires cwd as a project hint (Q6)", async () => {
    // projectFromCwd(cwd) === basename(cwd); with no explicit project, cwd scopes recall. A cwd whose
    // basename matches the seed project recalls it; a non-matching basename filters it out — proving
    // the parameter is wired, not accepted-and-ignored.
    const hit = textContent(await client.callTool({
      name: "begin_turn",
      arguments: { task: "Implement automatic memory hooks for Codex", cwd: "/tmp/verify-project", harness: "codex", tags: ["automation"], limit: 3 }
    }));
    assert(hit.includes("User prefers automatic memory hooks"), `cwd basename must scope recall to that project (Q6). Got:\n${hit}`);
    const miss = textContent(await client.callTool({
      name: "begin_turn",
      arguments: { task: "Implement automatic memory hooks for Codex", cwd: "/tmp/no-such-project", harness: "codex", tags: ["automation"], limit: 3 }
    }));
    assert(!miss.includes("User prefers automatic memory hooks"), `A non-matching cwd basename must filter the project out, proving cwd is not ignored (Q6). Got:\n${miss}`);
  });

  await stepAsync("task lifecycle creates session", async () => {
    const start = await client.callTool({
      name: "start_task",
      arguments: {
        task: "Add Codex lifecycle hooks for automatic memory capture",
        project: "verify-project",
        harness: "codex",
        tags: ["automation"],
        limit: 10
      }
    });
    const startText = textContent(start);
    assert(startText.includes("Session:"), "start_task did not return a session.");
    assert(!startText.includes("Pending review probe"), `start_task must not inject candidate memories by default. Got:\n${startText}`);
    // Q3: start_task surfaces each recalled memory id so the agent can echo usedMemoryIds back.
    assert(/\d{4}-\d{2}-\d{2}-\w+-[a-z0-9-]+-[0-9a-f]{8}/.test(startText), `start_task must surface recalled memory ids (Q3). Got:\n${startText}`);
    assert(startText.includes("usedMemoryIds"), "start_task must tell the agent to echo usedMemoryIds (Q3).");
    await client.callTool({
      name: "finish_task",
      arguments: {
        task: "Add Codex lifecycle hooks for automatic memory capture",
        outcome: "Verification task finished.",
        learned: "Lifecycle hooks are the automatic capture point.",
        nextAction: "Trust hooks and inspect hook-events.jsonl after new sessions.",
        project: "verify-project",
        harness: "codex",
        tags: ["automation", "hooks"],
        status: "completed",
        usedMemoryIds: []
      }
    });
  });

  await client.close();

}
