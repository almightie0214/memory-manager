// verify:offline — the fast gate (B9). Build + deterministic store/config/text/graph checks with
// NO Ollama dependency (no live daemon, no mock http server). `verify` stays the integration gate;
// this is the subset a pure store/config/text/graph change can run first. Every op used here
// (loadConfig, pure text/math/graph fns, store.appendRawEvent(success)/list/transitionMemory)
// avoids embedText/generateJson, so no Ollama is reached.
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, makeStore, memoryTemplate, root, sanitizedEnv } from "../../verify-lib.mjs";

export const expectedSteps = [
  "knowledge embed window is env-overridable, default 2000ms (R11-K1)",
  "knowledge min score is a separate env-overridable threshold, default 0.5 > minScore (A4-T08)",
  "project identity: worktree gitdir converges on the main checkout root; unresolvable skips (R11-K1)",
  "knowledge summary: frontmatter first, # heading fallback, neither skips (R11-K1)",
  "knowledge index: builds, re-embeds only content-hash changes, drops deletions, keeps counters (R11-K1)",
  "knowledge embeds share the hook deadline and abandon the in-flight embed, banking prior entries (R11-K1)",
  "knowledge index RMW: concurrent lock-guarded persists lose neither write (R11-K1)",
  "hook knowledge indexing fails open when the embed is unavailable (R11-K1)",
  "hook error log is capped when logging failures (A1-T03)",
  "knowledge ranking: score order, minScore, top-k default 5, dim filter (R11-K2)",
  "recall injection renders the Repo Knowledge section and kn: manifest ids; empty knowledge is byte-identical (R11-K2)",
  "memory search reuses a caller-supplied query embedding — one embed serves both corpora (R11-K2)",
  "recall reads a promoted-only sidecar and ignores a stale/missing one (A4-T01)",
  "search ranking coherence: tags OR, rankScore monotonic + carried, tight boost, embedding-mismatch signal (A4-T04)",
  "recall serving: union trigger, shared embedding, banked-index-only, fail-open skips (R11-K2)",
  "recall log shaping: both corpora's ids+scores in one entry; zero-hit keeps a marker but drops prompt text (A4-T06)",
  "kn: path normalization: backslashes, leading ./, and absolute worktree paths collapse to the repo-relative suffix (R11-K3)",
  "Usage Echo invites unserved kn: paths only when the corpus is warm (byte-identical without it) (R11-K3)",
  "drain kn: echo classification: hits→useCount, unserved→missCount, on the cwd-resolved index; memory credit untouched; unresolved ignored (R11-K3)",
  "drain kn: classification is discarded by the E3 error veto (low-trust session credits nothing) (R11-K3)"
];

export async function runSuite({ helpers, input }) {
  const { assert, assertRejects, mkdtempSync, step, stepAsync } = helpers;

  await stepAsync("knowledge embed window is env-overridable, default 2000ms (R11-K1)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const original = process.env.SELF_IMPROVE_KNOWLEDGE_EMBED_MS;
    try {
      delete process.env.SELF_IMPROVE_KNOWLEDGE_EMBED_MS;
      assert(loadConfig().knowledgeEmbedMs === 2000, "Absent SELF_IMPROVE_KNOWLEDGE_EMBED_MS must default to 2000.");
      process.env.SELF_IMPROVE_KNOWLEDGE_EMBED_MS = "500";
      assert(loadConfig().knowledgeEmbedMs === 500, "SELF_IMPROVE_KNOWLEDGE_EMBED_MS must be honored.");
      process.env.SELF_IMPROVE_KNOWLEDGE_EMBED_MS = "0";
      assert(loadConfig().knowledgeEmbedMs === 0, "A zero SELF_IMPROVE_KNOWLEDGE_EMBED_MS must be honored (knowledge indexing disabled).");
      process.env.SELF_IMPROVE_KNOWLEDGE_EMBED_MS = "-5";
      assert(loadConfig().knowledgeEmbedMs === 2000, "A negative SELF_IMPROVE_KNOWLEDGE_EMBED_MS must fall back to 2000.");
      process.env.SELF_IMPROVE_KNOWLEDGE_EMBED_MS = "not-a-number";
      assert(loadConfig().knowledgeEmbedMs === 2000, "A non-numeric SELF_IMPROVE_KNOWLEDGE_EMBED_MS must fall back to 2000.");
    } finally {
      if (original === undefined) delete process.env.SELF_IMPROVE_KNOWLEDGE_EMBED_MS;
      else process.env.SELF_IMPROVE_KNOWLEDGE_EMBED_MS = original;
    }
  });

  await stepAsync("knowledge min score is a separate env-overridable threshold, default 0.5 > minScore (A4-T08)", async () => {
    const { loadConfig } = await import(pathToFileURL(join(root, "dist", "config.js")));
    const original = process.env.SELF_IMPROVE_KNOWLEDGE_MIN_SCORE;
    try {
      delete process.env.SELF_IMPROVE_KNOWLEDGE_MIN_SCORE;
      const def = loadConfig();
      assert(def.knowledgeMinScore === 0.5, "Absent SELF_IMPROVE_KNOWLEDGE_MIN_SCORE must default to 0.5.");
      assert(def.knowledgeMinScore > def.minScore, "The knowledge threshold default must sit above the memory minScore default.");
      process.env.SELF_IMPROVE_KNOWLEDGE_MIN_SCORE = "0.72";
      assert(loadConfig().knowledgeMinScore === 0.72, "SELF_IMPROVE_KNOWLEDGE_MIN_SCORE must be honored.");
      process.env.SELF_IMPROVE_KNOWLEDGE_MIN_SCORE = "0";
      assert(loadConfig().knowledgeMinScore === 0, "A zero SELF_IMPROVE_KNOWLEDGE_MIN_SCORE must be honored.");
      process.env.SELF_IMPROVE_KNOWLEDGE_MIN_SCORE = "not-a-number";
      assert(loadConfig().knowledgeMinScore === 0.5, "A non-numeric SELF_IMPROVE_KNOWLEDGE_MIN_SCORE must fall back to 0.5.");
    } finally {
      if (original === undefined) delete process.env.SELF_IMPROVE_KNOWLEDGE_MIN_SCORE;
      else process.env.SELF_IMPROVE_KNOWLEDGE_MIN_SCORE = original;
    }
  });

  await stepAsync("project identity: worktree gitdir converges on the main checkout root; unresolvable skips (R11-K1)", async () => {
    const { resolveProjectRoot, projectKey, knowledgeIndexPath } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    const base = mkdtempSync(join(tmpdir(), "verify-offline-gitkey-"));
    const main = join(base, "main");
    mkdirSync(join(main, ".git"), { recursive: true });
    assert(await resolveProjectRoot(main) === resolve(main), ".git directory ⇒ cwd IS the main checkout root.");

    // A worktree's .git is a FILE pointing into <main>/.git/worktrees/<x> (git writes forward slashes).
    const wt = join(base, "wt");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${resolve(main).replace(/\\/g, "/")}/.git/worktrees/wt\n`, "utf8");
    const wtRoot = await resolveProjectRoot(wt);
    assert(wtRoot === resolve(main), `A worktree cwd must converge on the main checkout root. Got: ${wtRoot}`);
    assert(projectKey(wtRoot) === projectKey(main), "Worktree and main cwds must produce ONE project key.");
    assert(knowledgeIndexPath(base, projectKey(wtRoot)) === knowledgeIndexPath(base, projectKey(main)), "…and therefore ONE index file.");
    if (process.platform === "win32") {
      assert(projectKey(main.toUpperCase()) === projectKey(main), "Case variants must normalize to one key on win32.");
    }

    // No .git and a non-worktree gitdir pointer (e.g. a submodule) both skip, fail-open.
    const bare = join(base, "bare");
    mkdirSync(bare, { recursive: true });
    assert(await resolveProjectRoot(bare) === undefined, "No .git ⇒ undefined (skip indexing, fail-open).");
    const sub = join(base, "sub");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/sub\n", "utf8");
    assert(await resolveProjectRoot(sub) === undefined, "A non-worktree gitdir pointer must not resolve (fail-open skip).");
  });

  await stepAsync("knowledge summary: frontmatter first, # heading fallback, neither skips (R11-K1)", async () => {
    const { extractSummary } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    assert(extractSummary("---\nsummary: One line lesson\ntags: [x]\n---\n# Title\nbody") === "One line lesson", "summary frontmatter must win over the heading.");
    assert(extractSummary('---\nsummary: "Quoted lesson"\n---\nbody') === "Quoted lesson", "Surrounding quotes must be stripped from the summary.");
    assert(extractSummary("---\ntags: [x]\n---\n# Fallback heading\nbody") === "Fallback heading", "Frontmatter without summary must fall back to the # heading.");
    assert(extractSummary("# Heading only doc\n\nbody") === "Heading only doc", "A heading-only doc must use the heading.");
    assert(extractSummary("just prose, nothing else") === undefined, "A doc with neither summary nor heading is skipped, not an error.");
  });

  await stepAsync("knowledge index: builds, re-embeds only content-hash changes, drops deletions, keeps counters (R11-K1)", async () => {
    const { indexRepoKnowledge, knowledgeIndexPath, projectKey, readKnowledgeIndex } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-knowledge-"));
    const repo = join(dataDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "docs", "knowledge"), { recursive: true });
    writeFileSync(join(repo, "docs", "knowledge", "a.md"), "---\nsummary: Lesson A\n---\n# A\n", "utf8");
    writeFileSync(join(repo, "docs", "knowledge", "b.md"), "# Heading B\nbody\n", "utf8");
    writeFileSync(join(repo, "docs", "knowledge", "c.md"), "no summary, no heading\n", "utf8");
    const store = await makeStore(dataDir);
    const embedded = [];
    const run = () => indexRepoKnowledge({
      cwd: repo,
      dataDir,
      ollamaHost: "http://127.0.0.1:1",
      embedModel: "nomic-embed-text",
      deadlineAt: Date.now() + 3000,
      embedBudgetMs: 2000,
      persist: (indexPath, mutate) => store.updateKnowledgeIndex(indexPath, mutate),
      embed: async (text) => { embedded.push(text); return [0.1, 0.2]; }
    });

    await run();
    const indexPath = knowledgeIndexPath(dataDir, projectKey(repo));
    let index = await readKnowledgeIndex(indexPath);
    const byPath = () => Object.fromEntries(index.docs.map((doc) => [doc.path, doc]));
    assert(index && index.docs.length === 2, `Both summarized docs must be indexed; the summary-less one is skipped. Got: ${JSON.stringify(index?.docs?.map((doc) => doc.path))}`);
    let docs = byPath();
    const a = docs["docs/knowledge/a.md"];
    assert(a && a.summary === "Lesson A" && docs["docs/knowledge/b.md"]?.summary === "Heading B", "Entries must be keyed by repo-relative forward-slash paths with their summaries.");
    assert(a.embedDim === 2 && a.embedModel === "nomic-embed-text" && Array.isArray(a.embedding) && typeof a.hash === "string", "Entries must carry embedding + embedModel + dim + content hash.");
    assert(a.useCount === 0 && a.missCount === 0, "Fresh entries must start with zero counters.");
    assert(embedded.length === 2, `One embed per summarized doc. Got: ${embedded.length}`);
    assert(!existsSync(indexPath + ".tmp"), "Index persist must be atomic (no leftover .tmp).");

    await run();
    assert(embedded.length === 2, "An unchanged corpus must not re-embed (content-hash gate).");

    // Simulate the K3 drain incrementing a counter, then change a.md: the re-embed must keep the counter.
    await store.updateKnowledgeIndex(indexPath, (idx) => ({ ...idx, docs: idx.docs.map((doc) => doc.path === "docs/knowledge/a.md" ? { ...doc, useCount: 5 } : doc) }));
    writeFileSync(join(repo, "docs", "knowledge", "a.md"), "---\nsummary: Lesson A v2\n---\n# A\n", "utf8");
    await run();
    index = await readKnowledgeIndex(indexPath);
    docs = byPath();
    assert(embedded.length === 3, `Only the changed doc may re-embed. Got: ${embedded.length}`);
    assert(docs["docs/knowledge/a.md"].summary === "Lesson A v2", "A content change must refresh the stored summary.");
    assert(docs["docs/knowledge/a.md"].useCount === 5, "A re-embed must preserve the counters (RMW, not blind rewrite).");

    // A stored embedding from a different embedModel must be re-embedded even with an unchanged hash.
    await store.updateKnowledgeIndex(indexPath, (idx) => ({ ...idx, docs: idx.docs.map((doc) => doc.path === "docs/knowledge/b.md" ? { ...doc, embedModel: "old-model" } : doc) }));
    await run();
    index = await readKnowledgeIndex(indexPath);
    assert(embedded.length === 4, `A different stored embedModel must trigger a re-embed. Got: ${embedded.length}`);
    assert(byPath()["docs/knowledge/b.md"].embedModel === "nomic-embed-text", "The re-embed must restamp the current embedModel.");

    rmSync(join(repo, "docs", "knowledge", "b.md"));
    await run();
    index = await readKnowledgeIndex(indexPath);
    assert(index.docs.length === 1 && index.docs[0].path === "docs/knowledge/a.md", "A deleted doc must fall out of the index on the next scan.");

    // Removing the WHOLE docs/knowledge/ dir must evict every banked doc too — otherwise serving
    // keeps pointing at files that no longer exist, forever.
    rmSync(join(repo, "docs", "knowledge"), { recursive: true, force: true });
    await run();
    index = await readKnowledgeIndex(indexPath);
    assert(index && index.docs.length === 0, `A removed docs/knowledge/ dir must evict every banked doc. Got: ${JSON.stringify(index?.docs?.map((doc) => doc.path))}`);
  });

  await stepAsync("knowledge embeds share the hook deadline and abandon the in-flight embed, banking prior entries (R11-K1)", async () => {
    const { indexRepoKnowledge, knowledgeIndexPath, projectKey, readKnowledgeIndex } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-knowledge-budget-"));
    const repo = join(dataDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "docs", "knowledge"), { recursive: true });
    writeFileSync(join(repo, "docs", "knowledge", "a.md"), "---\nsummary: Lesson A\n---\n", "utf8");
    writeFileSync(join(repo, "docs", "knowledge", "b.md"), "---\nsummary: Lesson B\n---\n", "utf8");
    const store = await makeStore(dataDir);
    const indexPath = knowledgeIndexPath(dataDir, projectKey(repo));
    const base = {
      cwd: repo,
      dataDir,
      ollamaHost: "http://127.0.0.1:1",
      embedModel: "nomic-embed-text",
      persist: (path, mutate) => store.updateKnowledgeIndex(path, mutate)
    };

    // A spent shared deadline skips indexing entirely — serving already used the whole hook budget.
    let calls = 0;
    await indexRepoKnowledge({ ...base, deadlineAt: Date.now() - 1, embedBudgetMs: 2000, embed: async () => { calls++; return [0.1]; } });
    assert(calls === 0 && !existsSync(indexPath), "A spent deadline must skip indexing entirely (no embeds, no index write).");

    // The in-flight embed races the SHARED remainder (deadline − elapsed), never a fresh per-embed
    // clock: with ~500ms of hook budget left and a 10s embed window, a hung embed must be abandoned
    // around the remainder while the already-completed embed stays banked (per-embed persist).
    const startedAt = Date.now();
    await indexRepoKnowledge({
      ...base,
      deadlineAt: Date.now() + 500,
      embedBudgetMs: 10_000,
      embed: (text) => (text === "Lesson A" ? Promise.resolve([0.1, 0.2]) : new Promise(() => {}))
    });
    const elapsed = Date.now() - startedAt;
    assert(elapsed < 5000, `The in-flight embed must race the shared remainder, not its own 10s window. Took ${elapsed}ms.`);
    const index = await readKnowledgeIndex(indexPath);
    assert(index && index.docs.length === 1 && index.docs[0].path === "docs/knowledge/a.md", `Each completed embed must persist immediately — abandonment loses only the in-flight embed. Got: ${JSON.stringify(index?.docs?.map((doc) => doc.path))}`);
  });

  await stepAsync("knowledge index RMW: concurrent lock-guarded persists lose neither write (R11-K1)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-knowledge-rmw-"));
    const store = await makeStore(dataDir);
    const indexPath = join(dataDir, "knowledge", "idx.json");
    const doc = (path, patch) => ({ path, hash: "h", summary: "s", embedding: [0.1], embedModel: "m", embedDim: 1, useCount: 0, missCount: 0, ...patch });
    const upsert = (entry) => (index) => ({ root: "r", docs: [...(index?.docs ?? []).filter((item) => item.path !== entry.path), entry] });
    // The real writer topology: a hook persisting an embed vs the drain incrementing a counter.
    // Both go through the lock-guarded RMW, so neither write may clobber the other.
    await Promise.all([
      store.updateKnowledgeIndex(indexPath, upsert(doc("docs/knowledge/a.md", { hash: "h2" }))),
      store.updateKnowledgeIndex(indexPath, upsert(doc("docs/knowledge/b.md", { useCount: 3 })))
    ]);
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    assert(index.docs.length === 2, `Concurrent RMW persists must both land. Got: ${JSON.stringify(index.docs)}`);
    const byPath = Object.fromEntries(index.docs.map((item) => [item.path, item]));
    assert(byPath["docs/knowledge/a.md"].hash === "h2" && byPath["docs/knowledge/b.md"].useCount === 3, "Neither the embed persist nor the counter increment may be lost.");
    assert(!existsSync(indexPath + ".tmp"), "Index RMW must be atomic (no leftover .tmp).");
  });

  await stepAsync("hook knowledge indexing fails open when the embed is unavailable (R11-K1)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-knowledge-hook-"));
    const repo = join(dataDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "docs", "knowledge"), { recursive: true });
    writeFileSync(join(repo, "docs", "knowledge", "a.md"), "---\nsummary: Lesson A\n---\n", "utf8");
    // Unreachable Ollama: serving finds no memories and the knowledge embed fails — the hook must
    // stay silent, exit 0, and log the indexing failure instead of throwing (fail-open).
    const out = execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
      cwd: repo,
      env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir, OLLAMA_HOST: "http://127.0.0.1:1", SELF_IMPROVE_HOOK_MODE: "smart" }),
      input: JSON.stringify({ prompt: "anything", cwd: repo }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    });
    assert(out === "", `Hook must stay silent when knowledge embedding is unavailable. Got:\n${out}`);
    assert(readFileSync(join(dataDir, "hook-errors.jsonl"), "utf8").includes("KnowledgeIndex"), "The knowledge-indexing failure must be logged to hook-errors.jsonl, never thrown.");
  });

  await stepAsync("hook error log is capped when logging failures (A1-T03)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-hook-error-cap-"));
    const repo = join(dataDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "docs", "knowledge"), { recursive: true });
    writeFileSync(join(repo, "docs", "knowledge", "a.md"), "---\nsummary: Lesson A\n---\n", "utf8");
    writeFileSync(join(dataDir, "hook-errors.jsonl"), Array.from({ length: 1001 }, (_, i) => JSON.stringify({ event: `old-${i}` })).join("\n") + "\n", "utf8");
    execFileSync("node", [join(root, "dist", "hook.js"), "UserPromptSubmit", "codex"], {
      cwd: repo,
      env: sanitizedEnv({ MEMORY_MANAGER_DATA_DIR: dataDir, OLLAMA_HOST: "http://127.0.0.1:1", SELF_IMPROVE_HOOK_MODE: "smart" }),
      input: JSON.stringify({ prompt: "anything", cwd: repo }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    });
    const lines = readFileSync(join(dataDir, "hook-errors.jsonl"), "utf8").trim().split(/\r?\n/);
    assert(lines.length <= 1000, "hook-errors.jsonl must be capped.");
    assert(!lines.some((line) => line.includes("old-0")) && lines.some((line) => line.includes("KnowledgeIndex")), "Capping must drop oldest errors and keep the newest failure.");
  });

  await stepAsync("knowledge ranking: score order, minScore, top-k default 5, dim filter (R11-K2)", async () => {
    const { rankKnowledge } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    const doc = (path, embedding) => ({ path, hash: "h", summary: `sum ${path}`, embedding, embedModel: "m", embedDim: embedding.length, useCount: 0, missCount: 0 });
    // Query [1,0]; cosine([1,0],[1,k]) decreases in k, so d0..d6 are pre-ranked. Feed them shuffled.
    const docs = [4, 0, 6, 2, 5, 1, 3].map((k) => doc(`docs/knowledge/d${k}.md`, [1, k * 0.4]));
    const hits = rankKnowledge(docs, [1, 0], { minScore: 0 });
    assert(hits.length === 5, `Default top-k must be 5. Got: ${hits.length}`);
    assert(JSON.stringify(hits.map((hit) => hit.path)) === JSON.stringify([0, 1, 2, 3, 4].map((k) => `docs/knowledge/d${k}.md`)), `Hits must be ordered by descending score. Got: ${JSON.stringify(hits.map((hit) => hit.path))}`);
    assert(hits[0].summary === "sum docs/knowledge/d0.md" && typeof hits[0].score === "number" && hits[0].score > hits[4].score, "Hits must carry summary + score.");
    const explicit = rankKnowledge(docs, [1, 0], {
      minScore: 0,
      queryText: "Review this diff\nkn:docs/knowledge/d6.md"
    });
    assert(
      JSON.stringify(explicit.map((hit) => hit.path)) === JSON.stringify([6, 0, 1, 2, 3].map((k) => `docs/knowledge/d${k}.md`)),
      `An indexed knowledge path explicitly named by the query must pin ahead of semantic hits while preserving their order. Got: ${JSON.stringify(explicit.map((hit) => hit.path))}`
    );
    const focusedDocs = [
      doc("docs/knowledge/explicit.md", [0.7, Math.sqrt(1 - 0.7 ** 2)]),
      doc("docs/knowledge/semantic-a.md", [0.9, Math.sqrt(1 - 0.9 ** 2)]),
      doc("docs/knowledge/semantic-b.md", [0.86, Math.sqrt(1 - 0.86 ** 2)]),
      doc("docs/knowledge/tail-c.md", [0.82, Math.sqrt(1 - 0.82 ** 2)]),
      doc("docs/knowledge/tail-d.md", [0.8, 0.6])
    ];
    const focused = rankKnowledge(focusedDocs, [1, 0], {
      minScore: 0.5,
      queryText: "kn:docs/knowledge/explicit.md",
      focusTail: true
    });
    assert(
      JSON.stringify(focused.map((hit) => hit.path)) === JSON.stringify([
        "docs/knowledge/explicit.md",
        "docs/knowledge/semantic-a.md"
      ]),
      `Confidence-gap focusing must retain every explicit hit and cut the semantic tail at the first clear score cliff. Got: ${JSON.stringify(focused.map((hit) => hit.path))}`
    );
    const exactGap = rankKnowledge([
      doc("docs/knowledge/gap-head.md", [0.9, Math.sqrt(1 - 0.9 ** 2)]),
      doc("docs/knowledge/gap-tail.md", [0.87, Math.sqrt(1 - 0.87 ** 2)]),
      doc("docs/knowledge/gap-rest.md", [0.86, Math.sqrt(1 - 0.86 ** 2)])
    ], [1, 0], { minScore: 0.5, focusTail: true });
    assert(
      exactGap.length === 1 && exactGap[0].path === "docs/knowledge/gap-head.md",
      `The confidence-gap boundary is inclusive at 0.03. Got: ${JSON.stringify(exactGap.map((hit) => hit.path))}`
    );
    const multiExplicitDocs = [
      doc("docs/knowledge/explicit-low.md", [0.7, Math.sqrt(1 - 0.7 ** 2)]),
      doc("docs/knowledge/explicit-high.md", [0.95, Math.sqrt(1 - 0.95 ** 2)]),
      ...focusedDocs.slice(1)
    ];
    const multiExplicit = (paths) => rankKnowledge(multiExplicitDocs, [1, 0], {
      minScore: 0.5,
      queryText: paths.map((path) => `kn:${path}`).join(" "),
      focusTail: true
    }).map((hit) => hit.path);
    const explicitLow = "docs/knowledge/explicit-low.md";
    const explicitHigh = "docs/knowledge/explicit-high.md";
    assert(
      JSON.stringify(multiExplicit([explicitLow, explicitHigh])) === JSON.stringify([explicitLow, explicitHigh])
      && JSON.stringify(multiExplicit([explicitHigh, explicitLow])) === JSON.stringify([explicitHigh, explicitLow]),
      "Reordering multiple explicit paths must preserve their authored order without changing the semantic-tail cardinality."
    );
    const belowThreshold = rankKnowledge([
      doc("docs/knowledge/explicit-below.md", [0.4, Math.sqrt(1 - 0.4 ** 2)]),
      doc("docs/knowledge/semantic.md", [0.9, Math.sqrt(1 - 0.9 ** 2)])
    ], [1, 0], {
      minScore: 0.5,
      queryText: "kn:docs/knowledge/explicit-below.md"
    });
    assert(
      belowThreshold.length === 1 && belowThreshold[0].path === "docs/knowledge/semantic.md",
      `An explicit path below minScore must remain excluded. Got: ${JSON.stringify(belowThreshold.map((hit) => hit.path))}`
    );
    const sixExplicitPaths = Array.from({ length: 6 }, (_, index) => `docs/knowledge/explicit-${index + 1}.md`);
    const sixExplicit = rankKnowledge(
      sixExplicitPaths.map((path, index) => doc(path, [1, index * 0.01])),
      [1, 0],
      { minScore: 0, queryText: sixExplicitPaths.map((path) => `kn:${path}`).join(", ") }
    );
    assert(
      JSON.stringify(sixExplicit.map((hit) => hit.path)) === JSON.stringify(sixExplicitPaths.slice(0, 5)),
      `Explicit pinning must remain bounded to the caller's default top-k in authored order. Got: ${JSON.stringify(sixExplicit.map((hit) => hit.path))}`
    );
    // minScore is shared with memory search: below-threshold docs are dropped, not padded.
    // cosine([1,0],[1,0.4k]) = 1/√(1+(0.4k)²): k=0 → 1.0, k=1 → 0.928, k=2 → 0.781 — only two clear 0.9.
    const strict = rankKnowledge(docs, [1, 0], { minScore: 0.9 });
    assert(strict.length === 2 && strict.every((hit) => hit.score >= 0.9), `minScore must filter, same rule as memory search. Got: ${JSON.stringify(strict.map((hit) => [hit.path, hit.score]))}`);
    // A stored embedding whose dim mismatches the query embedding is unservable (same rule as memory search).
    const mixed = rankKnowledge([doc("docs/knowledge/dim3.md", [1, 0, 0]), doc("docs/knowledge/ok.md", [1, 0])], [1, 0], { minScore: 0 });
    assert(mixed.length === 1 && mixed[0].path === "docs/knowledge/ok.md", "Dim-mismatched entries must be filtered out, not scored.");
  });

  await stepAsync("recall injection renders the Repo Knowledge section and kn: manifest ids; empty knowledge is byte-identical (R11-K2)", async () => {
    const { buildRecallInjection } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    const memories = [{ id: "mem-a", title: "A", action: "do a" }];
    const knowledge = [
      { path: "docs/knowledge/x.md", summary: "Lesson X" },
      { path: "docs/knowledge/y.md", summary: "Lesson Y" }
    ];
    const meta = { harness: "codex", cwd: "/repos/x", receivedAt: "2026-07-04T00:00:00.000Z", dataDir: "/data/mm", nonce: "kn123" };

    const withKnowledge = buildRecallInjection(memories, meta, knowledge);
    assert(withKnowledge.contextFile.includes("## Repo Knowledge"), "Knowledge hits must render a dedicated Repo Knowledge section (separate from memories).");
    assert(withKnowledge.knowledgeMarker === "mm-knowledge-served: 2", `Knowledge hits must expose the served-count marker. Got: ${withKnowledge.knowledgeMarker}`);
    assert(
      withKnowledge.knowledgePathsMarker === "mm-knowledge-paths: kn:docs/knowledge/x.md, kn:docs/knowledge/y.md",
      `Knowledge hits must expose ordered repo-relative paths for AR parsing. Got: ${withKnowledge.knowledgePathsMarker}`
    );
    assert(withKnowledge.contextFile.includes("read the file"), "The section framing must tell the worker these are repo docs — read the file before relying on the summary.");
    assert(withKnowledge.contextFile.includes("- docs/knowledge/x.md — Lesson X") && withKnowledge.contextFile.includes("- docs/knowledge/y.md — Lesson Y"), `Each hit must be a repo-relative path + summary pointer line. Got:\n${withKnowledge.contextFile}`);
    assert(withKnowledge.contextFile.includes("## Recalled Memory IDs\nmem-a, kn:docs/knowledge/x.md, kn:docs/knowledge/y.md"), `kn: ids must JOIN the existing manifest line. Got:\n${withKnowledge.contextFile}`);
    assert(JSON.stringify(withKnowledge.evidenceEvent.injectedMemoryIds) === JSON.stringify(["mem-a", "kn:docs/knowledge/x.md", "kn:docs/knowledge/y.md"]), "kn: ids must join the MemoryInjection injected-id set (K3's classification evidence).");

    // Memory 0 + knowledge N is the PRIMARY serving mode on a relay-only machine: full artifacts, kn:-only manifest.
    const knowledgeOnly = buildRecallInjection([], meta, knowledge);
    assert(knowledgeOnly.pointer.startsWith("Memory context: "), "A knowledge-only injection must still produce the pointer line.");
    assert(knowledgeOnly.knowledgeMarker === "mm-knowledge-served: 2", `Knowledge-only hits must expose the served-count marker. Got: ${knowledgeOnly.knowledgeMarker}`);
    assert(
      knowledgeOnly.knowledgePathsMarker === "mm-knowledge-paths: kn:docs/knowledge/x.md, kn:docs/knowledge/y.md",
      `Knowledge-only hits must expose ordered repo-relative paths for AR parsing. Got: ${knowledgeOnly.knowledgePathsMarker}`
    );
    assert(knowledgeOnly.contextFile.includes("## Repo Knowledge") && knowledgeOnly.contextFile.includes("## Recalled Memory IDs\nkn:docs/knowledge/x.md, kn:docs/knowledge/y.md"), `A knowledge-only context file must carry the section and a kn:-only manifest. Got:\n${knowledgeOnly.contextFile}`);
    assert(knowledgeOnly.contextFile.includes("## Usage Echo"), "A knowledge-only context file must keep the Usage Echo instruction.");

    // No knowledge hits → byte-identical to the pre-R11 memory-only file (section omitted, no kn: ids).
    const bare = buildRecallInjection(memories, meta);
    assert(bare.contextFile === buildRecallInjection(memories, meta, []).contextFile, "Omitted and empty knowledge must render identically.");
    assert(
      bare.knowledgeMarker === undefined
      && bare.knowledgePathsMarker === undefined
      && buildRecallInjection(memories, meta, [], true).knowledgeMarker === undefined
      && buildRecallInjection(memories, meta, [], true).knowledgePathsMarker === undefined,
      "Zero knowledge must omit both markers, even with a warm corpus."
    );
    assert(!bare.contextFile.includes("Repo Knowledge") && !bare.contextFile.includes("kn:"), "Without knowledge hits the memory-recall output must be byte-identical to today (no section, no kn: ids).");
    assert(JSON.stringify(bare.evidenceEvent.injectedMemoryIds) === JSON.stringify(["mem-a"]), "Without knowledge hits the evidence id set is unchanged.");

    const overBudget = buildRecallInjection(memories, meta, Array.from({ length: 6 }, (_, index) => ({
      path: `docs/knowledge/d${index + 1}.md`,
      summary: `D${index + 1}`
    })));
    const boundedKnowledgeIds = Array.from({ length: 5 }, (_, index) => `kn:docs/knowledge/d${index + 1}.md`);
    assert(overBudget.knowledgeMarker === "mm-knowledge-served: 5", `The served-count marker must report the bounded delivered set. Got: ${overBudget.knowledgeMarker}`);
    assert(
      overBudget.knowledgePathsMarker === `mm-knowledge-paths: ${boundedKnowledgeIds.join(", ")}`,
      `The machine-readable path signal must stay bounded to five ordered hits. Got: ${overBudget.knowledgePathsMarker}`
    );
    assert(
      boundedKnowledgeIds.every((id) => overBudget.contextFile.includes(id))
      && !overBudget.contextFile.includes("kn:docs/knowledge/d6.md")
      && !overBudget.contextFile.includes("- docs/knowledge/d6.md"),
      "The context section and manifest must contain exactly the same bounded knowledge set as the path marker."
    );
    assert(
      JSON.stringify(overBudget.evidenceEvent.injectedMemoryIds) === JSON.stringify(["mem-a", ...boundedKnowledgeIds]),
      `Injection evidence must contain exactly the bounded knowledge set. Got: ${JSON.stringify(overBudget.evidenceEvent.injectedMemoryIds)}`
    );
  });

  await stepAsync("memory search reuses a caller-supplied query embedding — one embed serves both corpora (R11-K2)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-shared-embed-"));
    const store = await makeStore(dataDir, { minScore: 0.25 });
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(memoryTemplate({ state: "promoted", embeddingDim: 2, embedding: [1, 0] })) + "\n", "utf8");
    // Ollama is unreachable on purpose: a passthrough embedding must produce hits WITHOUT dialing.
    const results = await store.search("query", { queryEmbedding: [1, 0] });
    assert(results.length === 1 && results[0].memory.id === "mem-1" && results[0].score > 0.99, `search must rank against the supplied embedding without embedding again. Got: ${JSON.stringify(results.map((result) => result.memory.id))}`);
    // Without the passthrough the same call must still try to embed (and fail here) — proving the
    // passthrough is what skipped the second embed, not a behavior change.
    let dialed = false;
    try { await store.search("query"); } catch { dialed = true; }
    assert(dialed, "Without a supplied embedding, search must still own its embed call.");
  });

  await stepAsync("recall reads a promoted-only sidecar and ignores a stale/missing one (A4-T01)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-sidecar-"));
    const store = await makeStore(dataDir, { minScore: 0 });
    const promotedPath = join(dataDir, "memories.promoted.jsonl");
    const storePath = join(dataDir, "memories.jsonl");
    const row = (id, state) => memoryTemplate({ id, state, embeddingDim: 2, embedding: [1, 0] });
    const ids = (hits) => JSON.stringify(hits.map((hit) => hit.memory.id).sort());

    // No sidecar yet: recall falls back to a full parse and still excludes non-promoted rows (behavior unchanged).
    writeFileSync(storePath, [row("mem-p1", "promoted"), row("mem-p2", "promoted"), row("mem-c1", "candidate")].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
    assert(ids(await store.search("q", { queryEmbedding: [1, 0] })) === JSON.stringify(["mem-p1", "mem-p2"]), "Missing sidecar must fall back to promoted rows only.");

    // A store write must (re)build the sidecar holding only promoted rows.
    await store.transitionMemory("mem-c1", "validated", "A4-T01 sidecar build");
    assert(existsSync(promotedPath), "A store write must create the promoted sidecar.");
    const sidecarIds = readFileSync(promotedPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line).id).sort();
    assert(JSON.stringify(sidecarIds) === JSON.stringify(["mem-p1", "mem-p2"]), `Sidecar must hold only promoted rows. Got ${JSON.stringify(sidecarIds)}`);

    // A fresh sidecar (mtime >= store) is the actual read source: a sidecar narrower than the store wins.
    writeFileSync(promotedPath, JSON.stringify(row("mem-p1", "promoted")) + "\n", "utf8");
    const future = new Date(Date.now() + 60_000);
    utimesSync(promotedPath, future, future);
    assert(JSON.stringify((await store.search("q", { queryEmbedding: [1, 0] })).map((hit) => hit.memory.id)) === JSON.stringify(["mem-p1"]), "A fresh sidecar must be the recall read source.");

    // A generation left pending by a crash between primary and sidecar writes invalidates even a
    // same-tick/future-mtime sidecar. The full store remains the source of truth.
    writeFileSync(join(dataDir, "memories.promoted.generation.json"), JSON.stringify({
      status: "pending", generation: "crash-window"
    }), "utf8");
    assert(ids(await store.search("q", { queryEmbedding: [1, 0] })) === JSON.stringify(["mem-p1", "mem-p2"]), "A pending sidecar generation must fall back to the full promoted set.");

    // A stale sidecar (mtime < store) must be ignored — recall falls back to the store's promoted set.
    const past = new Date(Date.now() - 60_000);
    utimesSync(promotedPath, past, past);
    assert(ids(await store.search("q", { queryEmbedding: [1, 0] })) === JSON.stringify(["mem-p1", "mem-p2"]), "A stale sidecar must fall back to the full store.");

    // Exercise the writer failure path, not only a manufactured reader state: after the source
    // rewrite succeeds and the sidecar rewrite fails, pending must survive and recall must use source.
    const faultDir = mkdtempSync(join(tmpdir(), "verify-offline-sidecar-fault-"));
    const faultStore = await makeStore(faultDir, { minScore: 0 });
    const faultStorePath = join(faultDir, "memories.jsonl");
    const faultPromotedPath = join(faultDir, "memories.promoted.jsonl");
    writeFileSync(faultStorePath, [
      row("mem-fault-p1", "promoted"),
      row("mem-fault-c1", "candidate")
    ].map((memory) => JSON.stringify(memory)).join("\n") + "\n", "utf8");
    await faultStore.transitionMemory("mem-fault-c1", "validated", "build committed sidecar");
    const originalAtomicWrite = faultStore.atomicWrite.bind(faultStore);
    faultStore.atomicWrite = async (path, contents) => {
      if (path === faultPromotedPath) throw new Error("injected promoted sidecar failure");
      return originalAtomicWrite(path, contents);
    };
    await faultStore.transitionMemory("mem-fault-c1", "promoted", "source commits before sidecar failure");
    assert(JSON.parse(readFileSync(join(faultDir, "memories.promoted.generation.json"), "utf8")).status === "pending", "A real sidecar write failure must leave the generation pending.");
    assert(ids(await faultStore.search("q", { queryEmbedding: [1, 0] })) === JSON.stringify(["mem-fault-c1", "mem-fault-p1"]), "Recall must fall back to the source after a sidecar write failure.");

    // A lock-free reader that captures an old sidecar while a writer advances the generation must
    // re-check the marker after the read instead of returning the stale rows.
    const raceDir = mkdtempSync(join(tmpdir(), "verify-offline-sidecar-race-"));
    const raceStore = await makeStore(raceDir, { minScore: 0 });
    const raceStorePath = join(raceDir, "memories.jsonl");
    const racePromotedPath = join(raceDir, "memories.promoted.jsonl");
    writeFileSync(raceStorePath, [
      row("mem-race-p1", "promoted"),
      row("mem-race-c1", "candidate")
    ].map((memory) => JSON.stringify(memory)).join("\n") + "\n", "utf8");
    await raceStore.transitionMemory("mem-race-c1", "validated", "build race sidecar");
    const originalReadMemories = raceStore.readMemories.bind(raceStore);
    let injectConcurrentPromotion = true;
    raceStore.readMemories = async (path, label) => {
      const captured = await originalReadMemories(path, label);
      if (injectConcurrentPromotion && path === racePromotedPath) {
        injectConcurrentPromotion = false;
        await raceStore.transitionMemory("mem-race-c1", "promoted", "advance generation during read");
      }
      return captured;
    };
    assert(ids(await raceStore.search("q", { queryEmbedding: [1, 0] })) === JSON.stringify(["mem-race-c1", "mem-race-p1"]), "A generation change during sidecar read must retry from the source of truth.");
  });

  await stepAsync("search ranking coherence: tags OR, rankScore monotonic + carried, tight boost, embedding-mismatch signal (A4-T04)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-rank-"));
    const store = await makeStore(dataDir, { minScore: 0 });
    const row = (o) => memoryTemplate({ state: "promoted", embeddingDim: 2, ...o });
    const writeMemories = (rows) => writeFileSync(join(dataDir, "memories.jsonl"), rows.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");

    // Tags match as OR (ANY), not AND: two natural tags must not silently empty recall.
    writeMemories([
      row({ id: "tag-a", embedding: [1, 0], tags: ["alpha"] }),
      row({ id: "tag-b", embedding: [1, 0], tags: ["beta"] })
    ]);
    const orHits = await store.search("q", { queryEmbedding: [1, 0], tags: ["alpha", "beta"] });
    assert(orHits.length === 2, `Multi-tag recall must OR the tags (ANY match), not AND. Got ${orHits.length}.`);

    // rankScore is carried, drives ordering, and is monotone non-increasing; score stays raw cosine.
    assert(orHits.every((h) => typeof h.rankScore === "number" && typeof h.score === "number"), "Each result must carry both score (cosine) and rankScore (ordering value).");
    for (let i = 1; i < orHits.length; i++) assert(orHits[i - 1].rankScore >= orHits[i].rankScore, "Results must be sorted by rankScore (the displayed/logged value), monotone.");

    // Tight boost window: a marginally-relevant critical memory must not outrank a materially more
    // relevant one. Under the old 0.9..1.44 window it did (0.42×1.44 > 0.65×0.9).
    writeMemories([
      row({ id: "relevant", embedding: [0.65, 0.76], importance: "low", usefulness: 0 }),
      row({ id: "boosted", embedding: [0.42, 0.9], importance: "critical", usefulness: 10 })
    ]);
    const ranked = await store.search("q", { queryEmbedding: [1, 0] });
    assert(ranked[0].memory.id === "relevant", `The more-relevant memory must win; boost must not invert a ~1.6x relevance gap. Got ${JSON.stringify(ranked.map((h) => h.memory.id))}.`);

    // A4-T08: embedding-VERSION mismatch (model swap OR text-shape bump) is a visible signal, not a
    // silent empty. The stale row carries a different model#shape version, so it drops from ranking.
    writeMemories([
      row({ id: "match", embedding: [1, 0] }),
      row({ id: "stale", embedding: [1, 0], embeddingModel: "retired-model", embeddingVersion: "retired-model#text-v2" })
    ]);
    assert((await store.promotedEmbeddingMismatchCount()) === 1, "A promoted memory embedded with a retired model must be counted as a mismatch.");
    assert((await store.stats()).embeddingMismatch === 1, "stats() must expose the promoted embedding-mismatch count.");
    const matched = await store.search("q", { queryEmbedding: [1, 0] });
    assert(matched.length === 1 && matched[0].memory.id === "match", "A version-mismatched memory must be excluded from ranking (but counted, not silent).");
    // A4-T08: a legacy row whose version matches the model but NOT the current text shape also drops out.
    writeMemories([
      row({ id: "match", embedding: [1, 0] }),
      row({ id: "legacy-shape", embedding: [1, 0], embeddingVersion: "nomic-embed-text" })
    ]);
    assert((await store.promotedEmbeddingMismatchCount()) === 1, "A legacy pre-bump row (version = bare model) must count as a mismatch.");
    const afterBump = await store.search("q", { queryEmbedding: [1, 0] });
    assert(afterBump.length === 1 && afterBump[0].memory.id === "match", "A pre-bump text-shape row must fall out of ranking after the embeddingVersion bump.");
  });

  await stepAsync("recall serving: union trigger, shared embedding, banked-index-only, fail-open skips (R11-K2)", async () => {
    const { serveRecall, knowledgeIndexPath, projectKey } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-serve-"));
    const repo = join(dataDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const store = await makeStore(dataDir);
    const doc = (path, embedding, patch = {}) => ({ path, hash: "h", summary: `sum ${path}`, embedding, embedModel: "nomic-embed-text", embedDim: embedding.length, useCount: 0, missCount: 0, ...patch });
    // Serving reads ONLY the banked index — no docs/knowledge/ scan, no new embeds (serve first, index after).
    await store.updateKnowledgeIndex(knowledgeIndexPath(dataDir, projectKey(repo)), () => ({
      root: projectKey(repo),
      docs: [
        doc("docs/knowledge/hit.md", [1, 0]),
        doc("docs/knowledge/low.md", [-1, 0]),
        doc("docs/knowledge/stale.md", [1, 0], { embedModel: "old-model" })
      ]
    }));

    let embeds = 0;
    let receivedEmbedding = null;
    const queryVec = [1, 0];
    const served = await serveRecall({
      text: "q", cwd: repo, dataDir, embedModel: "nomic-embed-text", knowledgeMinScore: 0.25,
      embedQuery: async () => { embeds++; return queryVec; },
      searchMemories: async (_text, queryEmbedding) => { receivedEmbedding = queryEmbedding; return []; }
    });
    assert(embeds === 1, `Exactly ONE query embed must serve both corpora. Got: ${embeds}`);
    assert(receivedEmbedding === queryVec, "Memory search must receive the SAME query embedding (shared, not re-embedded).");
    // Union trigger: memory 0 + knowledge N still serves — the relay-only machine's primary mode.
    assert(served && served.memories.length === 0 && served.knowledge.length === 1 && served.knowledge[0].path === "docs/knowledge/hit.md", `Memory 0 + knowledge N must serve the knowledge hits (union trigger). Got: ${JSON.stringify(served)}`);
    assert(served.knowledge[0].summary === "sum docs/knowledge/hit.md" && typeof served.knowledge[0].score === "number", "Knowledge hits must carry path + summary + score.");

    await store.updateKnowledgeIndex(knowledgeIndexPath(dataDir, projectKey(repo)), () => ({
      root: projectKey(repo),
      docs: [
        doc("docs/knowledge/explicit.md", [0.7, Math.sqrt(1 - 0.7 ** 2)]),
        doc("docs/knowledge/semantic-a.md", [0.9, Math.sqrt(1 - 0.9 ** 2)]),
        doc("docs/knowledge/semantic-b.md", [0.86, Math.sqrt(1 - 0.86 ** 2)]),
        doc("docs/knowledge/tail.md", [0.82, Math.sqrt(1 - 0.82 ** 2)])
      ]
    }));
    const focused = await serveRecall({
      text: "Review kn:docs/knowledge/explicit.md", cwd: repo, dataDir, embedModel: "nomic-embed-text", knowledgeMinScore: 0.5,
      embedQuery: async () => queryVec,
      searchMemories: async () => []
    });
    assert(
      JSON.stringify(focused?.knowledge.map((hit) => hit.path)) === JSON.stringify([
        "docs/knowledge/explicit.md",
        "docs/knowledge/semantic-a.md"
      ]),
      `serveRecall must wire explicit pinning and confidence-gap focusing through the banked-index path. Got: ${JSON.stringify(focused?.knowledge.map((hit) => hit.path))}`
    );

    // A4-T08: knowledgeMinScore gates the knowledge corpus independently — raising it past every doc's
    // cosine empties knowledge; with no memory hits the union trigger then serves nothing.
    const strict = await serveRecall({
      text: "q", cwd: repo, dataDir, embedModel: "nomic-embed-text", knowledgeMinScore: 1.1,
      embedQuery: async () => queryVec,
      searchMemories: async () => []
    });
    assert(strict === undefined, "A knowledgeMinScore above every doc's cosine must drop the knowledge corpus (separate threshold honored).");

    // No resolvable project / no index: the query embed is never spent, memory recall is untouched.
    const bare = join(dataDir, "bare");
    mkdirSync(bare, { recursive: true });
    let bareEmbeds = 0;
    const memoryOnly = await serveRecall({
      text: "q", cwd: bare, dataDir, embedModel: "nomic-embed-text", knowledgeMinScore: 0.25,
      embedQuery: async () => { bareEmbeds++; return [1, 0]; },
      searchMemories: async (_text, queryEmbedding) => {
        assert(queryEmbedding === undefined, "Without a usable index, search must own its embed (today's exact path).");
        return [{ id: "mem-a", title: "A" }];
      }
    });
    assert(bareEmbeds === 0 && memoryOnly && memoryOnly.memories.length === 1 && memoryOnly.knowledge.length === 0, "A repo without a usable index must degrade to today's memory-only serving.");
    // Both corpora empty → no injection at all.
    const nothing = await serveRecall({
      text: "q", cwd: bare, dataDir, embedModel: "nomic-embed-text", knowledgeMinScore: 0.25,
      embedQuery: async () => [1, 0],
      searchMemories: async () => []
    });
    assert(nothing === undefined, "Zero hits in BOTH corpora must serve nothing (union trigger empty).");
  });

  await stepAsync("recall log shaping: both corpora's ids+scores in one entry; zero-hit keeps a marker but drops prompt text (A4-T06)", async () => {
    const { buildRecallLog } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    // A hit call: memory hit keeps its score (the hook used to drop it), and both corpora ride ONE
    // entry's aligned ids/scores — memory id first, then kn:<path>.
    const hit = buildRecallLog("my prompt", [{ id: "mem-a", score: 0.91 }], [{ path: "docs/knowledge/x.md", score: 0.77 }]);
    assert(hit.query === "my prompt", "A hit call must keep the query text.");
    assert(JSON.stringify(hit.returnedMemoryIds) === JSON.stringify(["mem-a", "kn:docs/knowledge/x.md"]), `Memory id then kn: id, aligned. Got: ${JSON.stringify(hit.returnedMemoryIds)}`);
    assert(JSON.stringify(hit.scores) === JSON.stringify([0.91, 0.77]), `Memory score must survive alongside the knowledge score. Got: ${JSON.stringify(hit.scores)}`);
    // Zero-hit in BOTH corpora: still log (so the miss is counted per corpus), but with no prompt text —
    // the full-prompt McpRecall doubled the log on every prompt in a memory-less repo.
    const miss = buildRecallLog("my prompt", [], []);
    assert(miss.query === "", "A zero-hit call must NOT carry the prompt text (log-size reduction).");
    assert(miss.returnedMemoryIds.length === 0 && miss.scores.length === 0, "A zero-hit call still logs (empty ids/scores) so dead-recall stays measurable.");
  });

  await stepAsync("kn: path normalization: backslashes, leading ./, and absolute worktree paths collapse to the repo-relative suffix (R11-K3)", async () => {
    const { normalizeKnPath } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    assert(normalizeKnPath("docs/knowledge/a.md") === "docs/knowledge/a.md", "An already-repo-relative path is unchanged.");
    assert(normalizeKnPath("docs\\knowledge\\a.md") === "docs/knowledge/a.md", "Windows backslashes must become forward slashes (else a Windows worker's miss is silently dropped).");
    assert(normalizeKnPath("./docs/knowledge/a.md") === "docs/knowledge/a.md", "A leading ./ must be stripped.");
    assert(normalizeKnPath(".\\docs\\knowledge\\a.md") === "docs/knowledge/a.md", "A backslash ./ prefix must normalize too.");
    assert(normalizeKnPath("I:/repo/.relay/worktrees/t/docs/knowledge/a.md") === "docs/knowledge/a.md", "An absolute worktree path must collapse to its docs/knowledge/ suffix.");
    assert(normalizeKnPath("C:\\repo\\.relay\\worktrees\\t\\docs\\knowledge\\a.md") === "docs/knowledge/a.md", "An absolute backslash worktree path must collapse to its docs/knowledge/ suffix.");
    assert(normalizeKnPath("something/else.md") === "something/else.md", "A path without a docs/knowledge/ segment is left as-is (it will resolve to no indexed doc → ignored fail-open).");
  });

  await stepAsync("Usage Echo invites unserved kn: paths only when the corpus is warm (byte-identical without it) (R11-K3)", async () => {
    const { buildRecallInjection } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    const memories = [{ id: "mem-a", title: "A", action: "do a" }];
    const meta = { harness: "codex", cwd: "/repos/x", receivedAt: "2026-07-04T00:00:00.000Z", dataDir: "/data/mm", nonce: "kn9" };
    const INVITE = "kn:docs/knowledge/<file>.md";

    // Corpus warm but zero ranked hits (memory-only serve): the invitation must still appear — this is the
    // survivorship case (worker consults the full M9 menu, ranking served none) the miss metric exists for.
    const warm = buildRecallInjection(memories, meta, [], true);
    assert(warm.contextFile.includes("## Usage Echo") && warm.contextFile.includes(INVITE) && warm.contextFile.includes("NOT served"), `A warm corpus must invite unserved kn: paths in the explicit repo-relative form. Got:\n${warm.contextFile}`);

    // Served knowledge hits are themselves proof the corpus is warm → invitation appears even without the flag.
    const served = buildRecallInjection(memories, meta, [{ path: "docs/knowledge/x.md", summary: "X" }]);
    assert(served.contextFile.includes(INVITE), "Served knowledge hits must carry the miss invitation too.");

    // Corpus absent (no flag, no hits) → byte-identical to pre-R11: no invitation, no kn: anywhere.
    const cold = buildRecallInjection(memories, meta);
    assert(cold.contextFile === buildRecallInjection(memories, meta, [], false).contextFile, "Absent corpus and explicit-false must render identically.");
    assert(!cold.contextFile.includes("kn:") && cold.contextFile.includes("## Usage Echo"), "Without a warm corpus the context file must keep the base Usage Echo but mention no kn: at all (byte-identical to today).");
  });

  await stepAsync("drain kn: echo classification: hits→useCount, unserved→missCount, on the cwd-resolved index; memory credit untouched; unresolved ignored (R11-K3)", async () => {
    const { knowledgeIndexPath, projectKey, readKnowledgeIndex } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-kn-echo-"));
    const repo = join(dataDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true }); // a .git DIRECTORY ⇒ this cwd is a main checkout root
    const store = await makeStore(dataDir);
    const indexPath = knowledgeIndexPath(dataDir, projectKey(repo));
    const doc = (path, patch = {}) => ({ path, hash: "h", summary: `s ${path}`, embedding: [0.1], embedModel: "nomic-embed-text", embedDim: 1, useCount: 0, missCount: 0, ...patch });
    await store.updateKnowledgeIndex(indexPath, () => ({ root: projectKey(repo), docs: [doc("docs/knowledge/served.md"), doc("docs/knowledge/unserved.md")] }));

    // A promoted memory recalled+used this session — its credit must survive the kn: classification pass.
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify({ ...memoryTemplate({ id: "mem-x", project: "p", harness: "codex", usefulness: 0 }), state: "promoted" }) + "\n", "utf8");

    // Injection evidence: mem-x + one SERVED knowledge pointer. cwd = the repo, so increments must land on
    // THIS repo's index (never "whichever index contains the path").
    await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: repo, harness: "codex", injectedMemoryIds: ["mem-x", "kn:docs/knowledge/served.md"], echoNonce: "kn1", contextPath: join(dataDir, "context", "kn1.md") });
    // Worker echo: the memory id, the served doc (hit), the same UNSERVED doc via two path variants
    // (backslash+./ and absolute-backslash — both must collapse to one miss), and a ghost not in the index.
    mkdirSync(join(dataDir, "echo"), { recursive: true });
    writeFileSync(join(dataDir, "echo", "kn1"), [
      "mem-x",
      "kn:docs/knowledge/served.md",
      "kn:.\\docs\\knowledge\\unserved.md",
      `kn:${repo}\\docs\\knowledge\\unserved.md`,
      "kn:docs/knowledge/ghost.md"
    ].join("\n") + "\n", "utf8");
    // A hook_stop marker (no sessionOutcome → non-error) binds the injection via the temporal window.
    writeFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify({ id: "cp-stop", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "codex", cwd: repo, payload: {} }) + "\n", "utf8");

    await store.drainPending();

    const byPath = Object.fromEntries((await readKnowledgeIndex(indexPath)).docs.map((d) => [d.path, d]));
    assert(byPath["docs/knowledge/served.md"].useCount === 1 && byPath["docs/knowledge/served.md"].missCount === 0, `A served+echoed doc must raise useCount only. Got: ${JSON.stringify(byPath["docs/knowledge/served.md"])}`);
    assert(byPath["docs/knowledge/unserved.md"].missCount === 1 && byPath["docs/knowledge/unserved.md"].useCount === 0, `An unserved+echoed doc must raise missCount once (both path variants collapse to one miss). Got: ${JSON.stringify(byPath["docs/knowledge/unserved.md"])}`);
    assert(!("docs/knowledge/ghost.md" in byPath), "A kn: path resolving to no indexed doc must be ignored fail-open (never added to the index).");
    // Memory credit path is untouched by kn: handling.
    assert((await store.list()).find((m) => m.id === "mem-x").usefulness === 1, "The memory id must still be credited (markSuccessfulUse) — kn: classification must not swallow it.");
    // R8-style observability: the hit/miss classification is logged (coverage derivable from the log alone).
    const echoLog = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((e) => e.event === "McpRecall" && e.tool === "knowledge-echo");
    assert(echoLog && JSON.stringify(echoLog.knowledgeHits) === JSON.stringify(["docs/knowledge/served.md"]), `The classification log must record the hits. Got: ${JSON.stringify(echoLog)}`);
    assert(echoLog.knowledgeMisses.includes("docs/knowledge/unserved.md") && echoLog.knowledgeMisses.includes("docs/knowledge/ghost.md"), `The classification log must record the misses (incl. the fail-open ghost). Got: ${JSON.stringify(echoLog.knowledgeMisses)}`);
  });

  await stepAsync("drain kn: classification is discarded by the E3 error veto (low-trust session credits nothing) (R11-K3)", async () => {
    const { knowledgeIndexPath, projectKey, readKnowledgeIndex } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-kn-veto-"));
    const repo = join(dataDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const store = await makeStore(dataDir);
    const indexPath = knowledgeIndexPath(dataDir, projectKey(repo));
    const doc = (path) => ({ path, hash: "h", summary: `s ${path}`, embedding: [0.1], embedModel: "nomic-embed-text", embedDim: 1, useCount: 0, missCount: 0 });
    await store.updateKnowledgeIndex(indexPath, () => ({ root: projectKey(repo), docs: [doc("docs/knowledge/served.md"), doc("docs/knowledge/unserved.md")] }));
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify({ ...memoryTemplate({ id: "mem-x", project: "p", harness: "codex", usefulness: 0 }), state: "promoted" }) + "\n", "utf8");
    await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: repo, harness: "codex", injectedMemoryIds: ["mem-x", "kn:docs/knowledge/served.md"], echoNonce: "kn1", contextPath: join(dataDir, "context", "kn1.md") });
    mkdirSync(join(dataDir, "echo"), { recursive: true });
    writeFileSync(join(dataDir, "echo", "kn1"), ["mem-x", "kn:docs/knowledge/served.md", "kn:docs/knowledge/unserved.md"].join("\n") + "\n", "utf8");
    // sessionOutcome:"error" → the driver says the session failed; its whole echo (memory AND kn:) is vetoed.
    writeFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify({ id: "cp-stop", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "codex", cwd: repo, payload: { sessionOutcome: "error" } }) + "\n", "utf8");

    await store.drainPending();

    const byPath = Object.fromEntries((await readKnowledgeIndex(indexPath)).docs.map((d) => [d.path, d]));
    assert(byPath["docs/knowledge/served.md"].useCount === 0 && byPath["docs/knowledge/unserved.md"].missCount === 0, "An error-vetoed session must not move any kn: counter (uniform with memory credit veto).");
    assert((await store.list()).find((m) => m.id === "mem-x").usefulness === 0, "The error veto must also withhold memory credit.");
    assert(!existsSync(join(dataDir, "echo", "kn1")), "The vetoed echo file must be deleted.");
    const hasEchoLog = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).some((e) => e.tool === "knowledge-echo");
    assert(!hasEchoLog, "A vetoed session must not emit a knowledge-echo classification log.");
  });

}
