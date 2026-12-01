// Dashboard action endpoints: drain trigger + promotion-review (promote/reject) on the queue.
// Run: node --test test/dashboard-actions.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest } from "node:http";

const cleanups = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

const dataDir = mkdtempSync(join(tmpdir(), "test-dashboard-actions-"));
cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
process.env.MEMORY_MANAGER_DATA_DIR = dataDir;
process.env.NODE_ENV = "test";
process.env.MM_IGOR_TEST_BUNDLE = new URL("./fixtures/fake-igor-rpc.mjs", import.meta.url).pathname
  .replace(/^\/([A-Za-z]:\/)/, "$1");
process.env.MM_IGOR_TEST_WORKSPACE = dataDir;
writeFileSync(join(dataDir, "fake-igor-config.json"), JSON.stringify({ accounts: [] }), "utf8");

const memoryRow = (overrides) => ({
  id: "m1", kind: "insight", title: "t", summary: "s", content: "", context: "", lesson: "", action: "",
  evidence: "", related: [], project: "p", harness: "h", tags: [], importance: "medium", source: "agent-report",
  state: "validated", usefulness: 0, archiveCandidate: false, archiveReason: "",
  occurredAt: "2026-07-01T00:00:00.000Z", createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z",
  ...overrides
});
const candidateRow = (overrides) => ({
  id: "c1", state: "candidate", title: "cand", summary: "sum", kind: "insight", project: "p", harness: "h",
  futureUse: "", stability: "low", confidence: "low", specificity: "low", ephemeral: false,
  // Long enough to clear the thin-evidence auto-reject — thin evidence is exercised explicitly below.
  evidence: { text: "the user demonstrated this behavior across several separate sessions", checkpointId: "cp-1", eventIds: [], windowStart: "", windowEnd: "" },
  extractedAt: "2026-07-01T00:00:00.000Z", extractorModel: "m",
  ...overrides
});

async function startDashboard() {
  const { loadConfig } = await import("../dist/config.js");
  const { createDashboard } = await import("../dist/dashboard.js");
  const server = createDashboard(loadConfig());
  cleanups.push(() => new Promise((r) => server.close(r)));
  const port = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
  return `http://127.0.0.1:${port}`;
}
const post = (base, path, body, headers = { "content-type": "application/json" }) =>
  fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });

function rawPost(base, path, chunks, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, base), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers }
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    const writeChunk = (index) => {
      if (index >= chunks.length) {
        req.end();
        return;
      }
      req.write(chunks[index]);
      setTimeout(() => writeChunk(index + 1), 10);
    };
    writeChunk(0);
  });
}

test("every POST route applies loopback, origin, JSON and body-size guards before mutation", async () => {
  writeFileSync(join(dataDir, "candidates.jsonl"), JSON.stringify(candidateRow()) + "\n", "utf8");
  const base = await startDashboard();
  const routes = [
    ["/api/drain", {}],
    ["/api/llm-review", {}],
    ["/api/candidate-action", { id: "c1", action: "reject" }],
    ["/api/settings", {}]
  ];
  for (const [path, body] of routes) {
    const forgedHost = await rawPost(base, path, [Buffer.from(JSON.stringify(body))], {
      host: "attacker.example"
    });
    assert.equal(forgedHost.status, 403, `${path} must reject a non-loopback Host`);

    const crossOrigin = await post(base, path, body, {
      "content-type": "application/json",
      origin: "https://attacker.example"
    });
    assert.equal(crossOrigin.status, 403, `${path} must reject a non-loopback Origin`);

    const plain = await post(base, path, body, { "content-type": "text/plain" });
    assert.equal(plain.status, 403, `${path} must reject non-JSON content`);

    const oversized = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ padding: "가".repeat(30 * 1024) })
    });
    assert.equal(oversized.status, 413, `${path} must reject an oversized body`);
  }
  const candidates = readFileSync(join(dataDir, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(candidates[0].state, "candidate", "rejected requests must not mutate candidate state");
});

test("POST body decoding preserves a UTF-8 character split across request chunks", async () => {
  const base = await startDashboard();
  const extractModel = "모델-분할";
  const encoded = Buffer.from(JSON.stringify({ extractModel }), "utf8");
  const characterStart = encoded.indexOf(Buffer.from("모", "utf8"));
  assert.ok(characterStart >= 0);
  const response = await rawPost(base, "/api/settings", [
    encoded.subarray(0, characterStart + 1),
    encoded.subarray(characterStart + 1)
  ]);
  assert.equal(response.status, 200, response.body);
  const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
  assert.equal(saved.extractModel, extractModel);

  const invalid = await rawPost(base, "/api/settings", [Buffer.from([0xc3, 0x28])]);
  assert.equal(invalid.status, 400, "invalid UTF-8 must fail before settings mutation");
  assert.equal(
    JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).extractModel,
    extractModel
  );
});

test("reject retires a gate-failed candidate; promote flips a memory-backed one to promoted", async () => {
  writeFileSync(join(dataDir, "candidates.jsonl"), [
    JSON.stringify(candidateRow()),
    JSON.stringify(candidateRow({ id: "c2", state: "validated", memoryId: "m1" }))
  ].join("\n") + "\n", "utf8");
  writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(memoryRow()) + "\n", "utf8");
  const base = await startDashboard();

  const rejected = await post(base, "/api/candidate-action", { id: "c1", action: "reject", reason: "noise" });
  assert.equal(rejected.status, 200);
  const cands = readFileSync(join(dataDir, "candidates.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(cands.find((c) => c.id === "c1").state, "deprecated");
  assert.equal(cands.find((c) => c.id === "c1").rejectedReason, "noise");

  const promoted = await post(base, "/api/candidate-action", { id: "c2", action: "promote" });
  assert.equal(promoted.status, 200, await promoted.text().catch(() => ""));
  const memories = readFileSync(join(dataDir, "memories.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(memories.find((m) => m.id === "m1").state, "promoted");

  // The queue joins against memory state: a promoted-backed candidate is no longer "open".
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.candidates.length, 0, "resolved candidates must leave the review queue");

  // Guards hold for actions exactly like settings.
  const plain = await post(base, "/api/candidate-action", { id: "c2", action: "reject" }, { "content-type": "text/plain" });
  assert.equal(plain.status, 403);
});

test("LLM review chunks the queue, asks the configured model, and serves validated verdicts", async () => {
  // 12 open candidates → 2 chunked calls (10 + 2). The mock answers each chunk with valid verdicts
  // plus an unknown id and a bogus verdict — both must be filtered out.
  // 32 LLM-bound candidates — more than the 30-row table page, so this also pins "review covers the
  // whole open set, not the visible page".
  const ids = Array.from({ length: 32 }, (_, i) => `c${10 + i}`);
  const rows = ids.map((id) => candidateRow({ id, title: `durable tool note ${id}`, summary: "tool X quirk" }));
  // Hard negatives are auto-rejected without spending an LLM call: thin evidence and ephemeral.
  rows.push(candidateRow({ id: "c90", title: "one-off note", evidence: { text: "session_crons: []", checkpointId: "cp-1", eventIds: [], windowStart: "", windowEnd: "" } }));
  rows.push(candidateRow({ id: "c91", title: "ephemeral note", ephemeral: true }));
  writeFileSync(join(dataDir, "candidates.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const prompts = [];
  const mock = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      prompts.push(parsed);
      const chunkIds = [...parsed.messages[0].content.matchAll(/"id":"(c\d+)"/g)].map((m) => m[1]);
      const verdicts = chunkIds.map((id) => ({ id, verdict: "promote", reason: "durable and specific" }));
      verdicts.push({ id: "ghost", verdict: "reject", reason: "not in queue" }, { id: chunkIds[0], verdict: "explode", reason: "bogus verdict" });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ verdicts }) } }] }));
    });
  });
  cleanups.push(() => new Promise((r) => mock.close(r)));
  const mockPort = await new Promise((r) => mock.listen(0, "127.0.0.1", () => r(mock.address().port)));
  process.env.SELF_IMPROVE_EXTRACT_PROVIDER = "openai";
  process.env.SELF_IMPROVE_OPENAI_BASE_URL = `http://127.0.0.1:${mockPort}/v1`;
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ reviewModel: "big-brain" }), "utf8");
  const base = await startDashboard();

  const started = await post(base, "/api/llm-review", {});
  assert.equal(started.status, 202);
  let review;
  for (let i = 0; i < 100; i++) {
    review = (await (await fetch(`${base}/api/state`)).json()).review;
    if (review && !review.running) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(review.running, false, "review must finish");
  assert.equal(review.error, undefined, `review must not fail: ${review.error}`);
  assert.equal(review.model, "big-brain", "reviewModel setting must pick the model");
  assert.equal(prompts.length, 4, "32 LLM-bound candidates must go out as 4 chunks (batch timeout guard)");
  assert.equal(review.verdicts.length, 34, "review must cover ALL open candidates, not the 30-row table page");
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.candidates.length, 30, "the table itself stays a 30-row page");
  assert.equal(state.candidatesTotal, 34);
  const byId = new Map(review.verdicts.map((v) => [v.id, v]));
  assert.equal(byId.get("c90").verdict, "reject", "thin evidence must auto-reject without an LLM call");
  assert.match(byId.get("c90").reason, /thin evidence/);
  assert.equal(byId.get("c91").verdict, "reject", "ephemeral must auto-reject without an LLM call");
  assert.match(byId.get("c91").reason, /ephemeral/);
  assert.deepEqual(byId.get("c21"), { id: "c21", verdict: "promote", reason: "durable and specific" });
  const allPrompts = prompts.map((p) => p.messages[0].content).join("\n");
  assert.ok(!allPrompts.includes("c90") && !allPrompts.includes("c91"), "auto-rejected candidates must not spend LLM tokens");
  assert.ok(allPrompts.includes("durable tool note c21"), "prompt must carry the candidates");
  assert.equal(prompts[0].model, "big-brain");

  // Guard parity with the other mutating endpoints.
  const plain = await post(base, "/api/llm-review", {}, { "content-type": "text/plain" });
  assert.equal(plain.status, 403);

  // Don't leak provider routing into the drain test's child process.
  delete process.env.SELF_IMPROVE_EXTRACT_PROVIDER;
  delete process.env.SELF_IMPROVE_OPENAI_BASE_URL;
});

test("a running review can be stopped between chunks, keeping the verdicts so far", async () => {
  const ids = Array.from({ length: 25 }, (_, i) => `s${10 + i}`);
  writeFileSync(join(dataDir, "candidates.jsonl"),
    ids.map((id) => JSON.stringify(candidateRow({ id, title: `note ${id}` }))).join("\n") + "\n", "utf8");
  const mock = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const chunkIds = [...JSON.parse(body).messages[0].content.matchAll(/"id":"(s\d+)"/g)].map((m) => m[1]);
      const verdicts = chunkIds.map((id) => ({ id, verdict: "reject", reason: "noise" }));
      // Slow chunk: the stop request must land while chunk 1 is still in flight.
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ verdicts }) } }] }));
      }, 400);
    });
  });
  cleanups.push(() => new Promise((r) => mock.close(r)));
  const mockPort = await new Promise((r) => mock.listen(0, "127.0.0.1", () => r(mock.address().port)));
  process.env.SELF_IMPROVE_EXTRACT_PROVIDER = "openai";
  process.env.SELF_IMPROVE_OPENAI_BASE_URL = `http://127.0.0.1:${mockPort}/v1`;
  const base = await startDashboard();

  assert.equal((await post(base, "/api/llm-review", {})).status, 202);
  await new Promise((r) => setTimeout(r, 100));
  const stopped = await post(base, "/api/llm-review", { stop: true });
  assert.equal(stopped.status, 202, "stop on a running review must be accepted");

  let review;
  for (let i = 0; i < 100; i++) {
    review = (await (await fetch(`${base}/api/state`)).json()).review;
    if (review && !review.running) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(review.running, false);
  assert.equal(review.stopped, true, "state must say the review was stopped early");
  assert.equal(review.error, undefined, "a stop is not an error");
  assert.equal(review.verdicts.length, 10, "chunk 1's verdicts must survive the stop; later chunks never ran");

  // Stopping when nothing runs is a 409, and a fresh start resets the stop flag.
  assert.equal((await post(base, "/api/llm-review", { stop: true })).status, 409);

  delete process.env.SELF_IMPROVE_EXTRACT_PROVIDER;
  delete process.env.SELF_IMPROVE_OPENAI_BASE_URL;
});

test("drain endpoint runs dist/drain.js and reports its result", async () => {
  const base = await startDashboard();
  const started = await post(base, "/api/drain", {});
  assert.equal(started.status, 202);
  let drain;
  for (let i = 0; i < 100; i++) {
    drain = (await (await fetch(`${base}/api/state`)).json()).drain;
    if (drain && !drain.running && drain.lastReport) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(drain.running, false, "drain must finish");
  assert.ok(drain.lastReport.length > 0, "drain report must surface");
  assert.equal(drain.lastExit, 0, `drain must exit clean: ${drain.lastReport}`);
});
