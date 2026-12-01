// verify:offline — the fast gate (B9). Build + deterministic store/config/text/graph checks with
// NO Ollama dependency (no live daemon, no mock http server). `verify` stays the integration gate;
// this is the subset a pure store/config/text/graph change can run first. Every op used here
// (loadConfig, pure text/math/graph fns, store.appendRawEvent(success)/list/transitionMemory)
// avoids embedText/generateJson, so no Ollama is reached.
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeStore, memoryTemplate, root } from "../../verify-lib.mjs";

export const expectedSteps = [
  "store skips and quarantines corrupt lines, rewrites atomically",
  "state normalization is safe: missing/unknown state hydrates as candidate, not promoted (A3-T07)",
  "atomic rewrites use per-write temp files under concurrent writers (A2-T02)",
  "state transitions rewrite mirror note frontmatter (Q4)",
  "store steals stale locks from dead or timed-out holders",
  "acceptCandidate claims a gate-failed candidate under lock before creating memory",
  "A7-T02: finishTask exports the graph once (reuses remember's) and bakes repoNotePath before append",
  "event payloads are size-capped and secret-masked (P1/P2)"
];

export async function runSuite({ helpers, input }) {
  const { assert, assertRejects, mkdtempSync, step, stepAsync } = helpers;

  await stepAsync("store skips and quarantines corrupt lines, rewrites atomically", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-durability-"));
    const store = await makeStore(dataDir);
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(memoryTemplate({ id: "mem-valid-1" })) + "\n{ this is not valid json\n", "utf8");

    // S2: corrupt line skipped on read, valid line survives, corrupt line quarantined.
    const listed = await store.list();
    assert(listed.length === 1 && listed[0].id === "mem-valid-1", "Corrupt line must be skipped while valid record is kept.");
    const quarantined = readFileSync(join(dataDir, "corrupt-lines.jsonl"), "utf8");
    assert(quarantined.includes("this is not valid json"), "Corrupt line must be quarantined, not dropped.");
    assert(quarantined.includes('"sourceFile":"memories.jsonl"'), "Quarantine record must name the source file.");

    // S1 + S2: a rewrite preserves the valid record, drops the already-quarantined corrupt line, leaves no .tmp.
    await store.transitionMemory("mem-valid-1", "deprecated", "durability test");
    const rewritten = readFileSync(join(dataDir, "memories.jsonl"), "utf8");
    assert(rewritten.includes('"mem-valid-1"'), "Rewrite must preserve the valid memory.");
    assert(!rewritten.includes("this is not valid json"), "Rewrite must not resurrect the corrupt line.");
    assert(!existsSync(join(dataDir, "memories.jsonl.tmp")), "Atomic rewrite must leave no leftover .tmp file.");
    assert(readFileSync(join(dataDir, "corrupt-lines.jsonl"), "utf8").includes("this is not valid json"), "Quarantined corrupt line must survive the rewrite.");
  });

  await stepAsync("state normalization is safe: missing/unknown state hydrates as candidate, not promoted (A3-T07)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-state-norm-"));
    const store = await makeStore(dataDir);
    // Three rows: (1) kind-shaped with no state field, (2) kind-shaped with a garbage state string,
    // (3) legacy failure-shaped (no kind) with no state field.
    const noState = memoryTemplate({ id: "mem-nostate" });
    delete noState.state;
    const garbage = memoryTemplate({ id: "mem-garbage", state: "totally-bogus" });
    const legacy = { id: "mem-legacy", title: "old", summary: "old failure", mistake: "m", correction: "c", createdAt: "2026-06-30T00:00:00.000Z", updatedAt: "2026-06-30T00:00:00.000Z", embeddingModel: "nomic-embed-text", embedding: [0.1] };
    writeFileSync(join(dataDir, "memories.jsonl"), [noState, garbage, legacy].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");

    const listed = await store.list();
    const byId = Object.fromEntries(listed.map((m) => [m.id, m]));
    assert(byId["mem-nostate"].state === "candidate", "A kind-shaped row missing state must hydrate as candidate, not promoted.");
    assert(byId["mem-garbage"].state === "candidate", "An unknown state string must fall back to candidate, not pass through as a stuck record.");
    assert(byId["mem-legacy"].state === "candidate", "A legacy failure-shaped row missing state must hydrate as candidate (no implicit promoted grandfathering).");
    // Candidate state ⇒ excluded from the promoted-only recall/graph paths, but still transitionable.
    assert(listed.every((m) => m.state !== "promoted"), "No row must silently become promoted.");
    await store.transitionMemory("mem-garbage", "validated", "A3-T07 transitionability check");
    assert((await store.list()).find((m) => m.id === "mem-garbage").state === "validated", "A candidate-normalized row must be transitionable (allowedTransitions must not be empty).");
  });

  await stepAsync("atomic rewrites use per-write temp files under concurrent writers (A2-T02)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-atomic-write-"));
    const store = await makeStore(dataDir);
    const path = join(dataDir, "memories.jsonl");
    const fixedTmp = join(dataDir, "memories.jsonl.tmp");
    writeFileSync(fixedTmp, "sentinel", "utf8");

    for (let i = 0; i < 20; i++) {
      await Promise.all([
        store.atomicWrite(path, JSON.stringify(memoryTemplate({ id: `mem-a-${i}` })) + "\n"),
        store.atomicWrite(path, JSON.stringify(memoryTemplate({ id: `mem-b-${i}` })) + "\n")
      ]);
      const rows = readFileSync(path, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert(rows.length === 1 && /^mem-[ab]-\d+$/.test(rows[0].id), "Concurrent atomic writes must leave one intact JSONL record.");
    }

    assert(readFileSync(fixedTmp, "utf8") === "sentinel", "Atomic rewrites must not use the old fixed .tmp path.");
  });

  await stepAsync("state transitions rewrite mirror note frontmatter (Q4)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-mirror-"));
    const vaultDir = mkdtempSync(join(tmpdir(), "verify-offline-vault-"));
    const repoDir = mkdtempSync(join(tmpdir(), "verify-offline-repo-"));
    const obsidianFolder = "Self Improvement/Failures";
    const repoMemoryFolder = ".memory/agent";

    const { MemoryStore } = await import(pathToFileURL(join(root, "dist", "store.js")));
    const store = new MemoryStore({
      dataDir, ollamaHost: "http://127.0.0.1:1", embedModel: "nomic-embed-text",
      obsidianVault: vaultDir, obsidianFolder, repoMemoryFolder,
      graphifyDir: join(dataDir, "graphify"), hookMode: "smart", minScore: 0
    });

    // slugify("Mirror drift probe") === "mirror-drift-probe"; the mirror filename is deterministic,
    // now suffixed with the last 6 chars of the id ("mem-mirror-1" -> "rror-1") as the A4-T09
    // same-day/same-title collision disambiguator.
    const occurredAt = "2026-06-30T00:00:00.000Z";
    const base = `${occurredAt.slice(0, 10)}-mirror-drift-probe-rror-1.md`;
    const repoNotePath = join(repoDir, repoMemoryFolder, base);
    const obsidianPath = join(vaultDir, obsidianFolder, base);

    // Seed the store record with non-default usefulness + archiveCandidate so the mirror must pick up
    // all three drifting frontmatter fields (state, usefulness, archiveCandidate), not just state.
    const mem = memoryTemplate({ id: "mem-mirror-1", title: "Mirror drift probe", state: "validated", usefulness: 5, archiveCandidate: true, repoNotePath, occurredAt });
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(mem) + "\n", "utf8");

    // Pre-write STALE mirrors so the assertion proves they are rewritten, not just present.
    mkdirSync(join(repoDir, repoMemoryFolder), { recursive: true });
    mkdirSync(join(vaultDir, obsidianFolder), { recursive: true });
    const stale = "---\nstate: validated\nusefulness: 0\narchiveCandidate: false\n---\nstale body\n";
    writeFileSync(repoNotePath, stale, "utf8");
    writeFileSync(obsidianPath, stale, "utf8");

    await store.transitionMemory("mem-mirror-1", "promoted", "mirror refresh test");

    for (const [label, path] of [["Repo", repoNotePath], ["Obsidian", obsidianPath]]) {
      const note = readFileSync(path, "utf8");
      assert(note.includes("state: promoted"), `${label} mirror state must follow the transition (Q4).`);
      assert(note.includes("usefulness: 5"), `${label} mirror usefulness must match the store record (Q4).`);
      assert(note.includes("archiveCandidate: true"), `${label} mirror archiveCandidate must match the store record (Q4).`);
      assert(!note.includes("stale body"), `${label} mirror must be rewritten, not left drifting (Q4).`);
    }
  });

  await stepAsync("store steals stale locks from dead or timed-out holders", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-lock-"));
    const store = await makeStore(dataDir);
    const lockPath = join(dataDir, ".write.lock");
    const metaPath = join(lockPath, "meta.json");
    // A success PostToolUse event only touches the lock (no Ollama, no checkpoint extraction).
    const appendSuccessEvent = () => store.appendRawEvent({ event: "PostToolUse", receivedAt: "2026-06-30T00:00:00.000Z", payload: { status: "success" } });

    // S4: a lock older than 30s is stolen, so the write proceeds instead of timing out.
    mkdirSync(lockPath);
    writeFileSync(metaPath, JSON.stringify({ pid: process.pid, createdAt: new Date(Date.now() - 60_000).toISOString() }), "utf8");
    await appendSuccessEvent();
    assert(readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").includes('"event":"PostToolUse"'), "A timed-out lock must be stolen so the write proceeds.");
    assert(!existsSync(lockPath), "A stolen lock must be released after use.");

    // S4: a fresh lock whose holder pid is dead is also stolen.
    mkdirSync(lockPath);
    writeFileSync(metaPath, JSON.stringify({ pid: 2147483646, createdAt: new Date().toISOString() }), "utf8");
    await appendSuccessEvent();
    assert(readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).length === 2, "A dead-holder lock must be stolen so the second write proceeds.");
    assert(!existsSync(lockPath), "A stolen dead-holder lock must be released after use.");

    // A meta-less lock dir can be left by mkdir-success/writeFile-failure and must age out.
    mkdirSync(lockPath);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    await appendSuccessEvent();
    assert(readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).length === 3, "A meta-less timed-out lock must be stolen so the write proceeds.");
    assert(!existsSync(lockPath), "A stolen meta-less lock must be released after use.");
  });

  await stepAsync("acceptCandidate claims a gate-failed candidate under lock before creating memory", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-accept-claim-"));
    const store = await makeStore(dataDir);
    const candidate = {
      id: "cand-race-1",
      state: "candidate",
      title: "Durable workflow",
      summary: "Use one lock claim before accepting a candidate.",
      kind: "workflow",
      project: "repo",
      harness: "codex",
      futureUse: "Avoid duplicate accepts.",
      stability: "high",
      confidence: "high",
      specificity: "specific",
      ephemeral: false,
      evidence: { text: "evidence", checkpointId: "cp-1", eventIds: [], windowStart: "2026-06-30T00:00:00.000Z", windowEnd: "2026-06-30T00:00:00.000Z" },
      extractedAt: "2026-06-30T00:00:00.000Z",
      extractorModel: "test"
    };
    writeFileSync(join(dataDir, "candidates.jsonl"), `${JSON.stringify(candidate)}\n`, "utf8");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ embeddings: [[0.1]] }) });
    try {
      const results = await Promise.all([
        store.acceptCandidate(candidate.id, "reviewed"),
        store.acceptCandidate(candidate.id, "reviewed")
      ]);
      assert(results.filter((result) => result.memory).length === 1, "Concurrent accepts must create exactly one memory.");
      const memories = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert(memories.length === 1 && memories[0].state === "validated", "Concurrent accepts must persist exactly one validated memory.");
      const rows = readFileSync(join(dataDir, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert(rows.length === 1 && rows[0].state === "validated" && rows[0].memoryId === memories[0].id, "Candidate must be stamped with the one accepted memory.");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await stepAsync("A7-T02: finishTask exports the graph once (reuses remember's) and bakes repoNotePath before append", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a7t02-"));
    const repoDir = mkdtempSync(join(tmpdir(), "verify-offline-a7t02-repo-"));
    const store = await makeStore(dataDir);
    const originalFetch = globalThis.fetch;
    const originalExport = store.exportGraph.bind(store);
    let exports = 0;
    store.exportGraph = async () => { exports++; return originalExport(); };
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ embeddings: [[0.1, 0.2]] }) });
    try {
      // finishTask remembers the outcome (one graph export) and must NOT export a second time just to
      // return the path — the redundant whole-store re-serialize A7-T02 removes.
      const result = await store.finishTask({ task: "t", outcome: "done", learned: "a durable lesson", checkpoint: false, repoDir });
      assert(exports === 1, `finishTask must export the graph exactly once (remember's), got ${exports}.`);
      assert(result.graphPath === join(dataDir, "graphify", "self-improvement-graph.json"), "finishTask must return the deterministic graph path.");
      const memories = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
      assert(memories.length === 1, "One-line append must persist exactly one memory row.");
      // repoNotePath is present in the stored row ONLY if it was baked in before the append — the second
      // locked rewrite that used to patch it in is gone.
      assert(typeof memories[0].repoNotePath === "string" && memories[0].repoNotePath.startsWith(repoDir) && memories[0].repoNotePath.includes(".memory"), "repoNotePath must be baked into the appended record before the store append.");
    } finally {
      globalThis.fetch = originalFetch;
      store.exportGraph = originalExport;
    }
  });

  await stepAsync("event payloads are size-capped and secret-masked (P1/P2)", async () => {
    const { sanitizeEventPayload } = await import(pathToFileURL(join(root, "dist", "sanitize.js")));

    // P1: size caps apply to any event payload, not just PostToolUse.
    const big = "x".repeat(5000);
    const capped = sanitizeEventPayload({ prompt: big });
    assert(capped.prompt.truncated === true && capped.prompt.bytes === 5000, "Strings over 4000 chars must be truncated with {truncated, bytes}.");
    assert(capped.prompt.preview.length === 4000, "Truncated preview must cap at 4000 chars.");

    // P1: commands cap at 1000, tool_response is summarized.
    const cmd = sanitizeEventPayload({ command: "a".repeat(1500) });
    assert(cmd.command.truncated === true && cmd.command.preview.length === 1000, "Command strings must cap at 1000.");
    const tr = sanitizeEventPayload({ tool_response: "b".repeat(3000) });
    assert(tr.tool_response.truncated === true && tr.tool_response.preview.length === 1000, "tool_response must be summarized to a 1000-char preview.");

    // P2: credential shapes are masked before persistence.
    const masked = sanitizeEventPayload({
      prompt: "aws AKIAABCDEFGHIJKLMNOP and gh ghp_" + "A".repeat(36) + " and export SECRET_KEY=supersecretvalue123 and Authorization: Bearer abcdef123456",
      apiKey: "supersecretkeyvalue1234"
    });
    assert(!masked.prompt.includes("AKIAABCDEFGHIJKLMNOP"), "AWS access key ids must be masked.");
    assert(!masked.prompt.includes("supersecretvalue123"), "key=value credential assignments must be masked.");
    assert(!masked.prompt.includes("abcdef123456"), "Bearer tokens must be masked.");
    assert(masked.prompt.includes("***"), "Masked payload must contain the *** placeholder.");
    assert(masked.apiKey === "***", "Credential-shaped values under secret-ish keys must be masked.");

    // F2: vendor-prefixed env-name fields must be masked (suffix, not exact, key match).
    const envKeys = sanitizeEventPayload({
      OPENAI_API_KEY: "sk-" + "A".repeat(24),
      AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
    });
    assert(envKeys.OPENAI_API_KEY === "***", "Vendor-prefixed OPENAI_API_KEY field must be masked.");
    assert(envKeys.AWS_SECRET_ACCESS_KEY === "***", "Vendor-prefixed AWS_SECRET_ACCESS_KEY field must be masked.");

    // P2: long hex/base64 after a key-ish name, space-separated (no =/:), is masked.
    const spaced = sanitizeEventPayload({ prompt: "secret abcDEF0123abcDEF0123abcDEF0123 rest" });
    assert(!spaced.prompt.includes("abcDEF0123abcDEF0123"), "Long credential-shaped tokens after key-ish names must be masked.");
    // ...but ordinary prose after a key-ish word must survive (no 16+ credential token).
    const prose = sanitizeEventPayload({ prompt: "the secret handshake was fun" });
    assert(prose.prompt === "the secret handshake was fun", "Ordinary prose after a key-ish word must not be masked.");

    // A benign short value under a non-secret key must survive untouched.
    const plain = sanitizeEventPayload({ note: "hello world" });
    assert(plain.note === "hello world", "Non-credential values must not be altered.");

    const hardened = sanitizeEventPayload({
      pem: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----",
      url: "postgres://user:pass@localhost/db",
      tokenUrl: "https://deploy-token@example.com/path",
      prompt: [
        "github_pat_" + "A".repeat(82),
        "sk-" + "A".repeat(48),
        "AIza" + "A".repeat(35),
        "xoxb-" + "A".repeat(20),
        "eyJ" + "A".repeat(20) + ".eyJ" + "B".repeat(20) + "." + "C".repeat(20),
        'api_key="two words"',
        'password="x"',
        "authorization abcDEF0123abcDEF0123"
      ].join(" "),
      password: "7chars!",
      secretKeyBase: "short"
    });
    assert(hardened.pem === "***", "PEM blocks under secret-ish keys must be masked.");
    assert(hardened.url === "postgres://***@localhost/db", "URL userinfo credentials must be masked.");
    assert(hardened.tokenUrl === "https://***@example.com/path", "Passwordless URL userinfo credentials must be masked.");
    assert(!hardened.prompt.includes("github_pat_"), "GitHub fine-grained tokens must be masked.");
    assert(!hardened.prompt.includes("sk-"), "OpenAI sk tokens must be masked.");
    assert(!hardened.prompt.includes("AIza"), "Google API keys must be masked.");
    assert(!hardened.prompt.includes("xoxb-"), "Slack tokens must be masked.");
    assert(!hardened.prompt.includes(".eyJ"), "JWT-like tokens must be masked.");
    assert(!hardened.prompt.includes("two words"), "Quoted key=value secrets with spaces must be masked.");
    assert(!hardened.prompt.includes('"x"'), "Short quoted key=value secrets must be masked.");
    assert(!hardened.prompt.includes("abcDEF0123abcDEF0123"), "Authorization space-form credentials must be masked.");
    assert(hardened.password === "***", "Secret-keyed values must be masked regardless of length/charset.");
    assert(hardened.secretKeyBase === "***", "Common secret suffixes must be masked.");

    const nestedToolResponse = sanitizeEventPayload({ tool_response: { password: "x" } });
    assert(!nestedToolResponse.tool_response.preview.includes('"x"'), "tool_response object summaries must sanitize nested keyed secrets.");

    const cappedArray = sanitizeEventPayload({ items: Array.from({ length: 101 }, (_, index) => index) });
    assert(cappedArray.items.truncated === true && cappedArray.items.items.length === 100 && cappedArray.items.count === 101, "Arrays must cap at 100 items with a count.");

    const cappedPayload = sanitizeEventPayload({ items: Array.from({ length: 200 }, () => "x".repeat(4000)) });
    assert(cappedPayload.truncated === true && cappedPayload.bytes > 64 * 1024, "Sanitized event payloads must have an aggregate size cap.");
  });

}
