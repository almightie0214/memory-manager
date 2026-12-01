import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const EXPECTED_TOOLS = [
  ["enable_local_embedding", "Enable Local Embedding"],
  ["sync_graphify", "Sync Graphify"],
  ["begin_turn", "Begin Turn"],
  ["remember", "Remember"],
  ["record_failure", "Record Failure"],
  ["recall", "Recall"],
  ["search_lessons", "Search Lessons"],
  ["self_reflect", "Self Reflect"],
  ["start_task", "Start Task"],
  ["finish_task", "Finish Task"],
  ["validate_memory", "Validate Memory"],
  ["promote_memory", "Promote Memory"],
  ["deprecate_memory", "Deprecate Memory"],
  ["list_recent_memories", "List Recent Memories"],
  ["list_recent_failures", "List Recent Failures"],
  ["export_graphify", "Export Graphify"],
  ["list_candidates", "List Candidates"],
  ["accept_candidate", "Accept Candidate"],
  ["reject_candidate", "Reject Candidate"],
  ["process_pending", "Process Pending"],
  ["memory_stats", "Memory Stats"]
];

const EXPECTED_RESOURCES = [
  {
    name: "self-improvement-stats",
    title: "Self Improvement Memory Stats",
    uri: "self-improvement://stats",
    description: "Current memory store statistics.",
    mimeType: "application/json"
  },
  {
    name: "recent-failure-memories",
    title: "Recent Agent Memories",
    uri: "self-improvement://recent",
    description: "Recent self-improvement memories in Markdown.",
    mimeType: "text/markdown"
  }
];

const EXPECTED_INSTRUCTIONS =
  "Self-improvement memory MCP. Hooks only log events and inject recalled context — they do not manage task sessions. Session lifecycle is the agent's responsibility: call start_task at task start, remember for durable preferences/facts/workflows/decisions/tool notes, and finish_task at task end/failure/interruption (echo usedMemoryIds for usefulness credit). Use recall or begin_turn before risky work.";

const canonical = (value) => Array.isArray(value)
  ? value.map(canonical)
  : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
    : value;

async function withClient(run) {
  const dataDir = mkdtempSync(join(tmpdir(), "mcp-contract-"));
  const previous = process.env.MEMORY_MANAGER_DATA_DIR;
  process.env.MEMORY_MANAGER_DATA_DIR = dataDir;
  const { loadConfig } = await import("../dist/config.js");
  const { createMemoryMcp } = await import("../dist/index.js");
  const { server } = createMemoryMcp(loadConfig());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "contract-test", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await run({ client, dataDir });
  } finally {
    await client.close();
    await server.close();
    if (previous === undefined) delete process.env.MEMORY_MANAGER_DATA_DIR;
    else process.env.MEMORY_MANAGER_DATA_DIR = previous;
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test("MCP real-client manifest freezes tools, normalized schemas, instructions and resources", async () => {
  await withClient(async ({ client }) => {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map(({ name, title }) => [name, title]), EXPECTED_TOOLS);
    const schemaDigest = createHash("sha256")
      .update(JSON.stringify(canonical(tools.map(({ name, inputSchema }) => [name, inputSchema]))))
      .digest("hex");
    assert.equal(schemaDigest, "afa791c0fb657a6351123b87b39ddbed5ada070a57d66fee7de362e763e5b9be");
    assert.equal(client.getInstructions(), EXPECTED_INSTRUCTIONS);
    assert.deepEqual((await client.listResources()).resources, EXPECTED_RESOURCES);
  });
});

test("capability registrars observe one composition-owned store", async () => {
  await withClient(async ({ client, dataDir }) => {
    writeFileSync(join(dataDir, "candidates.jsonl"), `${JSON.stringify({
      id: "candidate-shared-store",
      state: "candidate",
      kind: "insight",
      title: "shared store",
      summary: "registrars share one state owner",
      project: "p",
      harness: "codex",
      futureUse: "contract test",
      stability: "high",
      confidence: "high",
      specificity: "high",
      ephemeral: false,
      evidence: { text: "a sufficiently long evidence string for the contract fixture", checkpointId: "cp", eventIds: [], windowStart: "", windowEnd: "" },
      extractedAt: "2026-07-29T00:00:00.000Z",
      extractorModel: "test"
    })}\n`, "utf8");

    const listed = await client.callTool({ name: "list_candidates", arguments: {} });
    assert.match(listed.content[0].text, /candidate-shared-store/);
    const rejected = await client.callTool({
      name: "reject_candidate",
      arguments: { candidateId: "candidate-shared-store", reason: "contract fixture" }
    });
    assert.equal(rejected.isError, undefined);
    assert.match(rejected.content[0].text, /deprecated/);

    const stats = await client.callTool({ name: "memory_stats", arguments: {} });
    assert.equal(JSON.parse(stats.content[0].text).dataDir, dataDir,
      "a sibling registrar must observe the same composition-owned store config");
    const row = JSON.parse(readFileSync(join(dataDir, "candidates.jsonl"), "utf8"));
    assert.equal(row.state, "deprecated", "the durable effect must be visible outside the registrar");
  });
});
