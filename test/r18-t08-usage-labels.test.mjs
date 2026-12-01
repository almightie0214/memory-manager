// R18-T08 regressions (P9). Imports dist/ — build first (npm test does via pretest).
// Run: node --test test/r18-t08-usage-labels.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeStore, memoryTemplate, root } from "../scripts/verify-lib.mjs";

const tmpDirs = [];
after(() => { for (const dir of tmpDirs.reverse()) rmSync(dir, { recursive: true, force: true }); });

test("R18-T08 durable usage labels: durable record beats surviving echo, legacy fallback, id/nonce dedup, knowledge-echo not shape-invalid (P9)", async () => {
  const { joinLabels } = await import(pathToFileURL(join(root, "dist", "label-export.js")));
  const events = [
    { id: "e1", event: "McpRecall", cwd: "/r", returnedMemoryIds: ["m1", "kn:docs/knowledge/a.md"], scores: [0.9, 0.8] },
    { id: "e2", event: "MemoryInjection", cwd: "/r", injectedMemoryIds: ["m1", "kn:docs/knowledge/a.md"], echoNonce: "n-durable", sessionId: "s1" },
    { id: "e3", event: "McpRecall", cwd: "/r", returnedMemoryIds: ["m2"], scores: [0.5] },
    { id: "e4", event: "MemoryInjection", cwd: "/r", injectedMemoryIds: ["m2"], echoNonce: "n-legacy" },
    // Drain's kn: hit/miss classification log has NO returnedMemoryIds by design — it is not a
    // serving call and must not be tallied as a shape-invalid skip (P9 second root cause).
    { id: "e5", event: "McpRecall", tool: "knowledge-echo", cwd: "/r", knowledgeHits: ["docs/knowledge/a.md"], knowledgeMisses: [] },
  ];
  const usageLabels = [
    { id: "ul-1", nonce: "n-durable", sessionId: "s1", servedIds: ["m1", "kn:docs/knowledge/a.md"], echoedIds: ["m1", "kn:docs/knowledge/b.md"], hits: ["m1"], misses: ["kn:docs/knowledge/b.md"], outcome: "success", recordedAt: "2026-07-10T00:00:00.000Z" },
    // Archive-style duplicate of the SAME record id → dropped by id dedup.
    { id: "ul-1", nonce: "n-durable", echoedIds: ["m1", "m1", "m1"], outcome: "success" },
    // Crash-retry re-append for the SAME nonce (fresh id) → nonce dedup, still counted once.
    { id: "ul-2", nonce: "n-durable", echoedIds: ["m1", "kn:docs/knowledge/b.md"], outcome: "success" },
  ];
  // Crash window: the durable record landed but the echo file survived too — durable wins, never both.
  const echoes = new Map([
    ["n-durable", ["m1", "kn:docs/knowledge/c.md"]],
    ["n-legacy", ["m2"]],
  ]);
  const art = joinLabels({ events, checkpoints: [], echoes, usageLabels });
  assert.equal(art.binding.mcpRecalls, 2, "knowledge-echo must not join the spine.");
  assert.equal(art.skipped.length, 0, `knowledge-echo must not be tallied shape-invalid (got ${JSON.stringify(art.skipped)}).`);
  const c1 = art.calls[0];
  assert.ok(c1.nonce === "n-durable" && c1.outcome === "success", "durable record binds the outcome without any checkpoint.");
  assert.deepEqual(
    c1.echoed,
    [{ id: "m1", label: "hit" }, { id: "kn:docs/knowledge/b.md", label: "miss" }],
    "durable echoedIds classified exactly once (id+nonce dedup; the surviving echo's kn:c.md must NOT leak in).",
  );
  const c2 = art.calls[1];
  assert.ok(c2.echoed.length === 1 && c2.echoed[0].id === "m2" && c2.echoed[0].label === "hit", "legacy surviving echo still classifies a nonce with no durable record.");
  // E3 veto carried durably: an error-outcome record vetoes its call's echoes.
  const veto = joinLabels({ events: events.slice(0, 2), checkpoints: [], echoes: new Map(), usageLabels: [{ id: "ul-v", nonce: "n-durable", echoedIds: ["m1"], outcome: "error" }] });
  assert.ok(veto.calls[0].vetoed === true && veto.calls[0].echoed[0].label === "vetoed", "a durable error record vetoes its call's echoes.");
});

test("R18-T08 drain appends usage-labels.jsonl before consuming echo; export rebuilds labels after deletion (P9)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "test-r18t08-labels-"));
  tmpDirs.push(dataDir);
  const store = await makeStore(dataDir);
  writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify({ ...memoryTemplate({ id: "m1", project: "p", harness: "codex", usefulness: 0 }), state: "promoted" }) + "\n", "utf8");
  await store.appendRawEvent({ event: "McpRecall", tool: "knowledge-recall", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/t8", harness: "codex", returnedMemoryIds: ["m1", "kn:docs/knowledge/a.md"], scores: [0.9, 0.8] });
  await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:00:01.000Z", cwd: "/repos/t8", harness: "codex", sessionId: "s-t8", echoNonce: "t8nonce1", injectedMemoryIds: ["m1", "kn:docs/knowledge/a.md"], contextPath: join(dataDir, "context", "t8nonce1.md") });
  mkdirSync(join(dataDir, "echo"), { recursive: true });
  writeFileSync(join(dataDir, "echo", "t8nonce1"), "m1\nkn:docs/knowledge/b.md\n", "utf8");
  writeFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify({ id: "cp-t8", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "codex", cwd: "/repos/t8", payload: { session_id: "s-t8", sessionOutcome: "success" } }) + "\n", "utf8");

  await store.drainPending();

  assert.ok(!existsSync(join(dataDir, "echo", "t8nonce1")), "the credited echo file is consumed (deleted) by drain.");
  const records = readFileSync(join(dataDir, "usage-labels.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(records.length, 1, `one durable record per consumed nonce (got ${records.length}).`);
  const rec = records[0];
  assert.ok(typeof rec.id === "string" && rec.id.length > 0, "record carries a stable id.");
  assert.ok(rec.nonce === "t8nonce1" && rec.sessionId === "s-t8" && rec.cwd === "/repos/t8", `record binds nonce/sessionId/cwd. Got: ${JSON.stringify(rec)}`);
  assert.deepEqual(rec.servedIds, ["m1", "kn:docs/knowledge/a.md"], "servedIds = the injected manifest.");
  assert.deepEqual(rec.echoedIds, ["m1", "kn:docs/knowledge/b.md"], "echoedIds = the raw echo lines.");
  assert.ok(rec.hits.includes("m1") && rec.misses.includes("kn:docs/knowledge/b.md") && rec.outcome === "success" && typeof rec.recordedAt === "string", `hits/misses/outcome/recordedAt recorded. Got: ${JSON.stringify(rec)}`);

  // Offline export rebuilds the SAME classification with the echo file gone (durable record path).
  const { joinLabels } = await import(pathToFileURL(join(root, "dist", "label-export.js")));
  const events = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const checkpoints = readFileSync(join(dataDir, "checkpoints.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const art = joinLabels({ events, checkpoints, echoes: new Map(), usageLabels: records });
  const call = art.calls.find((c) => c.nonce === "t8nonce1");
  assert.ok(call && call.outcome === "success", "the exported call binds the durable outcome after echo deletion.");
  const labelOf = (id) => call.echoed.find((e) => e.id === id)?.label;
  assert.ok(labelOf("m1") === "hit" && labelOf("kn:docs/knowledge/b.md") === "miss", `export rebuilds hit/miss from the durable record. Got: ${JSON.stringify(call.echoed)}`);

  // E3 veto: an error-outcome Stop still leaves a durable record (outcome "error") before deleting files.
  await store.appendRawEvent({ event: "MemoryInjection", receivedAt: "2026-06-30T00:02:00.000Z", cwd: "/repos/t8", harness: "codex", sessionId: "s-t8err", echoNonce: "t8nonce2", injectedMemoryIds: ["m1"], contextPath: join(dataDir, "context", "t8nonce2.md") });
  writeFileSync(join(dataDir, "echo", "t8nonce2"), "m1\n", "utf8");
  appendFileSync(join(dataDir, "checkpoints.jsonl"), JSON.stringify({ id: "cp-t8err", reason: "hook_stop", receivedAt: "2026-06-30T00:03:00.000Z", harness: "codex", cwd: "/repos/t8", payload: { session_id: "s-t8err", sessionOutcome: "error" } }) + "\n", "utf8");
  await store.drainPending();
  assert.ok(!existsSync(join(dataDir, "echo", "t8nonce2")), "the vetoed echo file is still discarded.");
  const vetoRec = readFileSync(join(dataDir, "usage-labels.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((r) => r.nonce === "t8nonce2");
  assert.ok(vetoRec && vetoRec.outcome === "error" && JSON.stringify(vetoRec.echoedIds) === JSON.stringify(["m1"]), `the veto path records a durable error label before discarding. Got: ${JSON.stringify(vetoRec)}`);
});

test("R18-T08 drain caps usage-labels.jsonl to the newest cap lines (eventLogCap)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "test-r18t08-cap-"));
  tmpDirs.push(dataDir);
  const store = await makeStore(dataDir, { eventLogCap: 3 });
  const lines = Array.from({ length: 8 }, (_, i) => JSON.stringify({ id: `ul-${i + 1}`, nonce: `n${i + 1}`, n: i + 1 }));
  writeFileSync(join(dataDir, "usage-labels.jsonl"), lines.join("\n") + "\n", "utf8");
  await store.drainPending();
  const kept = readFileSync(join(dataDir, "usage-labels.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l).n);
  assert.equal(kept.join(","), "6,7,8", "usage-labels.jsonl must cap to the newest cap lines.");
});
