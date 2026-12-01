import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, root, sanitizedEnv } from "../../verify-lib.mjs";
import { remember } from "../../verify-fixtures.mjs";

export const expectedSteps = [
  "hook runner records raw event",
  "post tool raw events are sanitized",
  "stop hook records only stop checkpoint",
  "hook runner does not store prompt memories",
  "smart UserPromptSubmit writes a pull context file and prints a pointer, no session (R7-E1)",
  "knowledge index warms across hook calls under the shared deadline and converges (R11-K1)",
  "warmed knowledge index serves ranked repo pointers on a machine with ZERO memories (R11-K2)",
  "knowledge index preserves counters on a per-doc read failure and evicts only truly-removed docs (A4-T05)",
  "extractSummary strips a UTF-8 BOM; normalizeKnPath case-folds on win32 (A4-T05)",
  "session start hook records only raw event",
  "graphify export contains relationships",
  "mirror sweep: Korean slug, filename disambiguator, Lesson section, tag hyphenate (A4-T09)",
  "stats are coherent"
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
  // This suite used to inherit MCP seeds from the monolithic runner. Build the
  // same minimum durable fixture locally so process isolation is real.
  const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
  const fixtureStore = new MemoryStore({
    dataDir,
    ollamaHost: env.OLLAMA_HOST,
    embedModel: env.OLLAMA_EMBED_MODEL,
    obsidianFolder: "Self Improvement/Failures",
    repoMemoryFolder: ".memory/agent",
    graphifyDir: join(dataDir, "graphify"),
    hookMode: "smart",
    minScore: 0
  });
  const { session } = await fixtureStore.startTask({
    task: "Hook verification fixture",
    project: "verify-project",
    harness: "codex"
  });
  const seeded = [];
  for (let index = 0; index < 4; index += 1) {
    const { memory } = await fixtureStore.remember({
      title: index === 0 ? "User prefers automatic memory hooks" : `Hook fixture ${index}`,
      kind: "workflow",
      summary: index === 0 ? "Automatic memory hooks should capture lifecycle context." : `Hook fixture summary ${index}`,
      content: index === 0 ? "Prefer automatic memory hooks for recurring agent work." : "",
      project: "verify-project",
      repoDir: dataDir,
      harness: "codex",
      tags: ["hooks"],
      related: index === 1 ? [seeded[0].id] : [],
      state: "promoted"
    });
    seeded.push(memory);
  }
  await fixtureStore.finishTask({
    sessionId: session.id,
    task: "Hook verification fixture",
    outcome: "Fixture ready.",
    project: "verify-project",
    harness: "codex",
    status: "completed",
    checkpoint: true
  });

  step("hook runner records raw event", () => {
    execFileSync(
      "node",
      [join(root, "dist", "hook.js"), "UserPromptSubmit"],
      {
        cwd: root,
        env,
        input: JSON.stringify({ prompt: "Remember that hook verification should record this prompt", cwd: root }),
        stdio: ["pipe", "pipe", "pipe"]
      }
    );
    const eventsPath = join(dataDir, "hook-events.jsonl");
    assert(existsSync(eventsPath), "hook-events.jsonl was not created.");
    assert(readFileSync(eventsPath, "utf8").includes("UserPromptSubmit"), "hook event was not recorded.");
  });

  step("post tool raw events are sanitized", () => {
    const hugePatch = "*** Begin Patch\n" + "x".repeat(12000) + "\n*** End Patch";
    execFileSync("node", [join(root, "dist", "hook.js"), "PostToolUse"], {
      cwd: root,
      env,
      input: JSON.stringify({
        cwd: root,
        tool_input: { command: hugePatch },
        tool_response: { stdout: hugePatch, stderr: "", exit_code: 0 },
        status: "success"
      }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const lastEvent = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).at(-1);
    assert(lastEvent.length < 5000, "PostToolUse raw event should not store full tool transcripts.");
    assert(!lastEvent.includes("x".repeat(1000)), "PostToolUse raw event should truncate large command/response content.");
    assert(lastEvent.includes('"truncated":true'), "Sanitized raw event should mark truncated fields.");
  });

  step("stop hook records only stop checkpoint", () => {
    const checkpointPath = join(dataDir, "checkpoints.jsonl");
    const before = readFileSync(checkpointPath, "utf8").trim().split(/\r?\n/).length;
    execFileSync("node", [join(root, "dist", "hook.js"), "Stop", "codex"], {
      cwd: root,
      env,
      input: JSON.stringify({ cwd: root, summary: "Stop hook verification" }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const newLines = readFileSync(checkpointPath, "utf8").trim().split(/\r?\n/).slice(before);
    assert(newLines.some((line) => line.includes('"reason":"hook_stop"')), "Stop hook did not record hook_stop checkpoint.");
    assert(!newLines.some((line) => line.includes('"reason":"explicit_finish_task"')), "Stop hook should not record explicit_finish_task checkpoint.");
  });

  step("hook runner does not store prompt memories", () => {
    const before = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).length;
    execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit"], {
      cwd: root,
      env,
      input: JSON.stringify({ prompt: "please continue", cwd: root }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const afterTrivial = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).length;
    execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit"], {
      cwd: root,
      env,
      input: JSON.stringify({ prompt: "post useTool hook 할 때마다 무조건 컨텍스트가 추가되는건 아니지?", cwd: root }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const afterQuestion = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).length;
    execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit"], {
      cwd: root,
      env,
      input: JSON.stringify({ prompt: "아직도 tool-failure-* 가 많은데.", cwd: root }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const afterToolMention = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).length;
    execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "claude"], {
      cwd: root,
      env,
      input: JSON.stringify({ prompt: "Always prefer lifecycle hooks for automatic memory capture", cwd: root }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const memories = readFileSync(join(dataDir, "memories.jsonl"), "utf8");
    const afterDurable = memories.trim().split(/\r?\n/).length;
    assert(afterTrivial === before, "Trivial prompt should not create a memory.");
    assert(afterQuestion === before, "Question prompts about tools/hooks should not create durable memories.");
    assert(afterToolMention === before, "Plain tool/hook mentions should not create durable memories.");
    assert(afterDurable === before, "UserPromptSubmit should not create memories.");
    assert(!memories.includes("Preference: Always prefer lifecycle hooks"), "Durable memory storage should require explicit remember.");
  });

  step("smart UserPromptSubmit writes a pull context file and prints a pointer, no session (R7-E1)", () => {
    // R7-E1: a prompt hook writes the recall block to <dataDir>/context/<nonce>.md and prints only a
    // pointer plus bounded knowledge markers on stdout (pull, not push); no session is created.
    const sessionsPath = join(dataDir, "sessions.jsonl");
    const before = existsSync(sessionsPath) ? readFileSync(sessionsPath, "utf8").trim().split(/\r?\n/).length : 0;
    const out = execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
      cwd: root,
      env,
      input: JSON.stringify({ prompt: "remind me about automatic memory hooks", cwd: root }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    });
    const after = existsSync(sessionsPath) ? readFileSync(sessionsPath, "utf8").trim().split(/\r?\n/).length : 0;

    // stdout starts with the self-describing pointer line naming the absolute context path; when
    // repo knowledge was actually served, count + ordered path markers follow.
    const lines = out.trim().split(/\r?\n/);
    assert((lines.length === 1 || lines.length === 3) && lines[0].startsWith("Memory context: "), `Hook must print a pointer line, plus only the two knowledge markers when applicable. Got:\n${out}`);
    const contextPath = lines[0].slice("Memory context: ".length).split(" — ")[0];
    assert(contextPath.startsWith(dataDir), `Pointer must name a dataDir-absolute context path. Got: ${contextPath}`);
    assert(existsSync(contextPath), `Context file the pointer names must exist (no dangling pointer). Path: ${contextPath}`);

    // The context file carries the recalled memory, the id manifest (worker's parse target), and the
    // Usage Echo instruction naming the dataDir-absolute echo path.
    const contextFile = readFileSync(contextPath, "utf8");
    assert(contextFile.includes("# Self-Improvement Context"), "Context file must keep the context header.");
    assert(contextFile.includes("automatic memory hooks"), `Context file must include the recalled promoted memory. Got:\n${contextFile}`);
    assert(contextFile.includes("## Recalled Memory IDs"), "Context file must expose the recalled-id manifest.");
    assert(contextFile.includes("## Usage Echo") && contextFile.includes(join(dataDir, "echo")), "Context file must name the dataDir-absolute echo path in the Usage Echo section.");
    const servedKnowledgePaths = contextFile.split(/\r?\n/)
      .filter((line) => line.startsWith("- docs/knowledge/"))
      .map((line) => line.slice(2).split(" — ")[0]);
    const servedKnowledgeCount = servedKnowledgePaths.length;
    assert(
      servedKnowledgeCount > 0
        ? lines.length === 3
          && lines[1] === `mm-knowledge-served: ${servedKnowledgeCount}`
          && lines[2] === `mm-knowledge-paths: ${servedKnowledgePaths.map((path) => `kn:${path}`).join(", ")}`
        : lines.length === 1,
      `Knowledge markers must appear iff Repo Knowledge was served, with the exact ordered set. Got stdout:\n${out}\ncontext:\n${contextFile}`
    );

    // R7-T05: the hook pre-creates <dataDir>/echo/ at injection so a worker appending to the Usage
    // Echo path with a bare shell redirect (`>`, which does not create parent dirs) never fails.
    assert(existsSync(join(dataDir, "echo")), "Hook must pre-create <dataDir>/echo/ at injection so the Usage Echo path is immediately writable (R7-T05).");

    // MemoryInjection evidence records the injected ids plus echoNonce + contextPath binding it to the files.
    const events = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const injection = [...events].reverse().find((event) => event.event === "MemoryInjection");
    assert(injection && Array.isArray(injection.injectedMemoryIds) && injection.injectedMemoryIds.length > 0, "Hook must append a MemoryInjection event listing the injected ids.");
    assert(injection.harness === "codex" && typeof injection.cwd === "string", "MemoryInjection evidence must carry harness+cwd for drain scoping.");
    assert(typeof injection.echoNonce === "string" && injection.echoNonce.length > 0, "MemoryInjection evidence must carry echoNonce (R7-E1).");
    assert(injection.contextPath === contextPath, "MemoryInjection contextPath must match the file the pointer named (R7-E1).");
    assert(after === before, "Prompt hook must not create a session.");
  });

  await stepAsync("knowledge index warms across hook calls under the shared deadline and converges (R11-K1)", async () => {
    const { knowledgeIndexPath, projectKey, readKnowledgeIndex } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    // A fake main-checkout repo (.git DIRECTORY) with two summarized docs; live Ollama embeds them
    // inside the hook's shared deadline, one lock-guarded persist per embed. One call usually
    // converges, but per-embed persist guarantees convergence across calls even if a cold model
    // load eats a call's window — so loop a few calls instead of asserting the first.
    const repo = mkdtempSync(join(tmpdir(), "verify-knowledge-repo-"));
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "docs", "knowledge"), { recursive: true });
    writeFileSync(join(repo, "docs", "knowledge", "alpha.md"), "---\nsummary: Alpha lesson about lazy drains\n---\n# Alpha\n", "utf8");
    writeFileSync(join(repo, "docs", "knowledge", "beta.md"), "# Beta heading lesson\nbody\n", "utf8");
    const indexPath = knowledgeIndexPath(dataDir, projectKey(repo));

    // A hook call may rarely die in process.exit teardown (Windows libuv async.c assertion — a
    // platform race, not hook logic; see docs/knowledge/windows-process-exit-libuv-assertion-flake.md).
    // Per-embed persist makes that loss-free, so warm-up asserts CONVERGENCE across calls, not any
    // one call's exit code.
    let cleanExits = 0;
    const warmCall = (cwd, prompt) => {
      try {
        execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
          cwd,
          env,
          input: JSON.stringify({ prompt, cwd }),
          stdio: ["pipe", "pipe", "pipe"]
        });
        cleanExits++;
      } catch {
        // teardown flake: the call's persists already landed (or the next call redoes them)
      }
    };
    let index;
    for (let call = 0; call < 5 && !(index && index.docs.length === 2); call++) {
      warmCall(repo, "warm the knowledge index");
      index = await readKnowledgeIndex(indexPath);
    }
    assert(index && index.docs.length === 2, `Warm-up must converge on both docs within a few hook calls. Got: ${JSON.stringify(index?.docs?.map((doc) => doc.path))}`);
    const alpha = index.docs.find((doc) => doc.path === "docs/knowledge/alpha.md");
    const beta = index.docs.find((doc) => doc.path === "docs/knowledge/beta.md");
    assert(alpha && alpha.summary === "Alpha lesson about lazy drains" && beta && beta.summary === "Beta heading lesson", "Index entries must carry the M9 summaries (frontmatter + heading fallback).");
    assert(alpha.embedding.length > 0 && alpha.embedDim === alpha.embedding.length && alpha.embedModel === env.OLLAMA_EMBED_MODEL, "Entries must carry a real embedding stamped with model + dim.");
    assert(alpha.useCount === 0 && alpha.missCount === 0, "Fresh entries must start with zero counters.");

    // A worktree cwd of the same repo converges on the SAME index file (project identity): add a
    // third doc to the MAIN checkout, then warm from the WORKTREE cwd. A raw-cwd-keyed (buggy)
    // implementation would scan the worktree dir (no docs there) and never index gamma — only
    // gitdir resolution to the main root lands it in the one real index.
    const wt = mkdtempSync(join(tmpdir(), "verify-knowledge-wt-"));
    writeFileSync(join(wt, ".git"), `gitdir: ${repo.replace(/\\/g, "/")}/.git/worktrees/wt\n`, "utf8");
    writeFileSync(join(repo, "docs", "knowledge", "gamma.md"), "---\nsummary: Gamma lesson from a worktree\n---\n", "utf8");
    const indexFileCount = () => readdirSync(join(dataDir, "knowledge")).length;
    const filesBefore = indexFileCount();
    let converged;
    for (let call = 0; call < 5 && !(converged && converged.docs.length === 3); call++) {
      warmCall(wt, "worktree warms the main index");
      converged = await readKnowledgeIndex(indexPath);
    }
    assert(converged && converged.docs.some((doc) => doc.path === "docs/knowledge/gamma.md"), `A worktree-cwd hook call must write the MAIN checkout's index (project identity). Got: ${JSON.stringify(converged?.docs?.map((doc) => doc.path))}`);
    assert(indexFileCount() === filesBefore, "A worktree cwd must not mint a second index file (no fragmentation).");
    // The teardown flake is rare; EVERY call crashing is a hook regression, not the flake.
    assert(cleanExits >= 1, "At least one warm-up hook call must exit 0 (silent-exit contract).");
  });

  await stepAsync("warmed knowledge index serves ranked repo pointers on a machine with ZERO memories (R11-K2)", async () => {
    const { knowledgeIndexPath, projectKey, readKnowledgeIndex } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    // Fresh data dir = zero personal memories: the (memory ∪ knowledge) union trigger is what
    // injects here — the pre-R11 hook early-returned on memory 0 and never wrote a context file.
    const serveDataDir = mkdtempSync(join(tmpdir(), "verify-knowledge-serve-"));
    const repo = mkdtempSync(join(tmpdir(), "verify-knowledge-serve-repo-"));
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "docs", "knowledge"), { recursive: true });
    writeFileSync(join(repo, "docs", "knowledge", "alpha.md"), "---\nsummary: Alpha lesson about lazy drains\n---\n# Alpha\n", "utf8");
    writeFileSync(join(repo, "docs", "knowledge", "beta.md"), "---\nsummary: Beta lesson about echo credit\n---\n# Beta\n", "utf8");
    // minScore 0 keeps the live-embed similarity out of the assertion; ranking quality is offline-tested.
    const serveEnv = { ...env, MEMORY_MANAGER_DATA_DIR: serveDataDir, SELF_IMPROVE_MIN_SCORE: "0" };
    let cleanExits = 0;
    const hookCall = (prompt) => {
      try {
        const out = execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
          cwd: repo,
          env: serveEnv,
          input: JSON.stringify({ prompt, cwd: repo }),
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"]
        });
        cleanExits++;
        return out;
      } catch (error) {
        // Windows libuv teardown flake — stdout (the pointer) was already flushed if serving ran.
        const stderr = error?.stderr?.toString() ?? "";
        if (stderr.includes("UV_HANDLE_CLOSING") && stderr.includes("src\\win\\async.c")) {
          return error?.stdout?.toString() ?? "";
        }
        throw error;
      }
    };

    // Warm first (serve-first ordering means call N's embeds serve call N+1), then serve.
    const indexPath = knowledgeIndexPath(serveDataDir, projectKey(repo));
    let index;
    for (let call = 0; call < 5 && !(index && index.docs.length === 2); call++) {
      hookCall("warm the knowledge index");
      index = await readKnowledgeIndex(indexPath);
    }
    assert(index && index.docs.length === 2, `Setup: warm-up must converge on both docs. Got: ${JSON.stringify(index?.docs?.map((doc) => doc.path))}`);

    let out = "";
    for (let call = 0; call < 3 && !out.includes("Memory context: "); call++) {
      out = hookCall("what did we learn about lazy drains?");
    }
    assert(!existsSync(join(serveDataDir, "memories.jsonl")), "Setup: this machine must have ZERO personal memories (the union trigger's primary mode).");
    const pointerLine = out.trim().split(/\r?\n/).find((line) => line.startsWith("Memory context: "));
    assert(pointerLine, `A warmed call must print the pointer even with zero memories (union trigger). Got:\n${out}`);
    const contextPath = pointerLine.slice("Memory context: ".length).split(" — ")[0];
    const contextFile = readFileSync(contextPath, "utf8");
    assert(contextFile.includes("## Repo Knowledge"), `The context file must carry the Repo Knowledge section. Got:\n${contextFile}`);
    assert(contextFile.includes("- docs/knowledge/alpha.md — Alpha lesson about lazy drains"), `Hits must be repo-relative path + summary pointer lines. Got:\n${contextFile}`);
    assert(contextFile.includes("kn:docs/knowledge/"), "kn: ids must join the Recalled Memory IDs manifest.");
    const events = readFileSync(join(serveDataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const injection = [...events].reverse().find((event) => event.event === "MemoryInjection");
    assert(injection && injection.injectedMemoryIds.some((id) => id.startsWith("kn:docs/knowledge/")), "MemoryInjection evidence must carry the kn: ids (K3's classification upper bound).");
    assert(cleanExits >= 1, "At least one serve hook call must exit 0; deterministic hook crashes must not be swallowed.");
  });

  await stepAsync("knowledge index preserves counters on a per-doc read failure and evicts only truly-removed docs (A4-T05)", async () => {
    const { indexRepoKnowledge, knowledgeIndexPath, projectKey, readKnowledgeIndex } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    const repo = mkdtempSync(join(tmpdir(), "verify-knowledge-counters-repo-"));
    const kdir = join(repo, "docs", "knowledge");
    mkdirSync(join(repo, ".git"));
    mkdirSync(kdir, { recursive: true });
    // beta: a real readable doc whose content matches the banked hash (no re-embed).
    // alpha: made UNREADABLE by shadowing it with a DIRECTORY — readFile → EISDIR (a non-ENOENT
    //   per-doc failure, the AV-EBUSY class the finding targets), NOT a real deletion.
    // gamma: banked but truly gone from disk (must still be evicted).
    const betaContent = "---\nsummary: Beta preserved\n---\n# Beta\n";
    writeFileSync(join(kdir, "beta.md"), betaContent, "utf8");
    mkdirSync(join(kdir, "alpha.md"));
    const betaHash = createHash("sha256").update(betaContent).digest("hex");
    const banked = env.OLLAMA_EMBED_MODEL;
    const indexPath = knowledgeIndexPath(dataDir, projectKey(repo));
    mkdirSync(join(dataDir, "knowledge"), { recursive: true });
    writeFileSync(indexPath, JSON.stringify({
      root: projectKey(repo),
      docs: [
        { path: "docs/knowledge/alpha.md", hash: "stale", summary: "Alpha banked", embedding: [0.1, 0.2], embedModel: banked, embedDim: 2, useCount: 5, missCount: 3 },
        { path: "docs/knowledge/beta.md", hash: betaHash, summary: "Beta preserved", embedding: [0.3, 0.4], embedModel: banked, embedDim: 2, useCount: 7, missCount: 1 },
        { path: "docs/knowledge/gamma.md", hash: "gone", summary: "Gamma removed", embedding: [0.5, 0.6], embedModel: banked, embedDim: 2, useCount: 9, missCount: 4 }
      ]
    }), "utf8");
    // Single-threaded RMW persist (the lock in store.updateKnowledgeIndex is unneeded here).
    const persist = async (p, mutate) => writeFileSync(p, JSON.stringify(mutate(await readKnowledgeIndex(p))), "utf8");
    const embed = async () => { throw new Error("A4-T05: no doc should need embedding (beta hash matches, alpha unreadable, gamma gone)"); };
    await indexRepoKnowledge({
      cwd: repo, dataDir, ollamaHost: env.OLLAMA_HOST, embedModel: banked,
      deadlineAt: Date.now() + 10_000, embedBudgetMs: 5_000, persist, embed
    });
    const after = await readKnowledgeIndex(indexPath);
    const alpha = after.docs.find((d) => d.path === "docs/knowledge/alpha.md");
    const beta = after.docs.find((d) => d.path === "docs/knowledge/beta.md");
    const gamma = after.docs.find((d) => d.path === "docs/knowledge/gamma.md");
    assert(alpha && alpha.useCount === 5 && alpha.missCount === 3, `A transient per-doc readFile failure must NOT evict the entry or lose its counters. Got: ${JSON.stringify(alpha)}`);
    assert(beta && beta.useCount === 7 && beta.missCount === 1, `A readable, unchanged doc keeps its counters. Got: ${JSON.stringify(beta)}`);
    assert(!gamma, "A doc truly removed from disk must still be evicted.");
  });

  await stepAsync("extractSummary strips a UTF-8 BOM; normalizeKnPath case-folds on win32 (A4-T05)", async () => {
    const { extractSummary, normalizeKnPath } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    assert(extractSummary("﻿---\nsummary: With BOM\n---\n") === "With BOM", "A leading BOM must not block frontmatter matching.");
    assert(extractSummary("﻿# Heading only\n") === "Heading only", "A leading BOM must not block the heading fallback.");
    if (process.platform === "win32") {
      assert(normalizeKnPath("SUB\\DOCS\\KNOWLEDGE\\Lesson.md") === "DOCS/KNOWLEDGE/Lesson.md", "win32 must collapse a case-variant docs/knowledge segment while preserving the original case for slicing.");
    }
  });

  step("session start hook records only raw event", () => {
    const before = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).length;
    execFileSync("node", [join(root, "dist", "hook.js"), "SessionStart", "codex"], {
      cwd: root,
      env,
      input: JSON.stringify({ cwd: root }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const after = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).length;
    assert(after === before, "SessionStart should not create a memory.");
  });

  step("graphify export contains relationships", () => {
    const graphPath = join(dataDir, "graphify", "self-improvement-graph.json");
    assert(existsSync(graphPath), "Graphify export was not created.");
    const graph = JSON.parse(readFileSync(graphPath, "utf8"));
    assert(graph.nodes.some((node) => node.type === "agent-memory"), "Graph has no agent-memory node.");
    assert(graph.nodes.some((node) => node.type === "kind" && node.label === "workflow"), "Graph has no workflow kind node.");
    assert(Array.isArray(graph.links), "Graphify export must use links, not edges.");
    assert(graph.links.some((edge) => edge.relation === "IS_KIND" && edge.confidence === "EXTRACTED"), "Graph has no Graphify-style IS_KIND edge.");
    assert(graph.links.some((edge) => edge.relation === "TAGGED" && edge.confidence_score === 1), "Graph has no Graphify-style TAGGED edge.");
    assert(graph.links.some((edge) => edge.relation === "RELATED_TO" && edge.confidence === "INFERRED"), "Graph has no Graphify-style RELATED_TO edge.");
    assert(graph.nodes.some((node) => typeof node.source_file === "string" && node.source_file.includes(".memory")), "Graph source_file does not point at repo memory note.");
  });

  await stepAsync("mirror sweep: Korean slug, filename disambiguator, Lesson section, tag hyphenate (A4-T09)", async () => {
    const { slugify } = await import(pathToFileURL(join(root, "dist", "text.js")));
    const { writeObsidianNote, writeRepoMemoryNote } = await import(pathToFileURL(join(root, "dist", "integrations.js")));

    // (2) slugify preserves Korean instead of collapsing every non-ASCII title to the "memory" fallback.
    const koSlug = slugify("한글 제목 테스트");
    assert(koSlug !== "memory" && /[가-힣]/.test(koSlug), `slugify must preserve Korean, not collapse to fallback. Got: ${koSlug}`);
    // underscores stay word separators (hyphenated), not glued away — a regression the \w→\p{L} swap risks.
    assert(slugify("foo_bar_baz") === "foo-bar-baz", `slugify must hyphenate underscore separators. Got: ${slugify("foo_bar_baz")}`);

    const mirrorDir = mkdtempSync(join(tmpdir(), "verify-mirror-"));
    const cfg = { obsidianVault: join(mirrorDir, "vault"), obsidianFolder: "notes", repoMemoryFolder: ".memory/agent" };
    const mem = (id) => ({
      id, occurredAt: "2026-07-04T00:00:00.000Z", title: "같은 제목", project: "p", harness: "codex",
      kind: "workflow", state: "promoted", importance: 3, usefulness: 0, archiveCandidate: false,
      source: "extracted", summary: "s", content: "c", lesson: "the lesson", action: "a", context: "ctx",
      tags: ["code review"], related: []
    });

    // (3) same date + same title, different ids → distinct mirror files (no silent overwrite).
    const p1 = await writeObsidianNote(cfg, mem("2026-07-04-workflow-x-aaaaaa11"));
    const p2 = await writeObsidianNote(cfg, mem("2026-07-04-workflow-x-bbbbbb22"));
    assert(p1 && p2 && p1 !== p2, `Same-day same-title memories must not collide on one filename. Got: ${p1} vs ${p2}`);
    assert(existsSync(p1) && existsSync(p2), "Both disambiguated mirror notes must exist on disk.");

    // (5) multi-word tag renders hyphenated so the Obsidian inline tag line stays a single tag.
    const obsidian = readFileSync(p1, "utf8");
    assert(obsidian.includes("#code-review"), `Multi-word tag must hyphenate. Got:\n${obsidian}`);
    assert(!/#code review/.test(obsidian), "Multi-word tag must not leave a space-broken #tag on the Obsidian line.");

    // (4) repo mirror note carries the Lesson field the Obsidian mirror already includes.
    const repoPath = await writeRepoMemoryNote(cfg, mem("2026-07-04-workflow-x-cccccc33"), join(mirrorDir, "repo"));
    assert(repoPath && readFileSync(repoPath, "utf8").includes("## Lesson"), "Repo mirror note must include a ## Lesson section.");
  });

  step("stats are coherent", () => {
    const memories = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/);
    const sessions = readFileSync(join(dataDir, "sessions.jsonl"), "utf8").trim().split(/\r?\n/);
    assert(memories.length >= 4, `Expected at least 4 memories, got ${memories.length}.`);
    assert(sessions.length >= 1, `Expected at least 1 session, got ${sessions.length}.`);
  });}
