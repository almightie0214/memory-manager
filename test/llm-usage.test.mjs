// Token accounting: every LLM call appends a usage row to llm-usage.jsonl (best-effort, local),
// and the dashboard aggregates 24h/all-time per role+provider.
// Run: node --test test/llm-usage.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

const cleanups = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

const dataDir = mkdtempSync(join(tmpdir(), "test-llm-usage-"));
cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
process.env.MEMORY_MANAGER_DATA_DIR = dataDir;

test("openai calls append usage rows with token counts", async () => {
  const mock = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/embeddings") {
      res.end(JSON.stringify({ data: [{ embedding: [1, 2] }], usage: { prompt_tokens: 7, total_tokens: 7 } }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 100, completion_tokens: 25 } }));
    }
  });
  cleanups.push(() => new Promise((r) => mock.close(r)));
  const port = await new Promise((r) => mock.listen(0, "127.0.0.1", () => r(mock.address().port)));
  process.env.SELF_IMPROVE_EXTRACT_PROVIDER = "openai";
  process.env.SELF_IMPROVE_EMBED_PROVIDER = "openai";
  process.env.SELF_IMPROVE_OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;

  const { embedText, generateJson } = await import("../dist/ollama.js");
  await generateJson("http://localhost:11434", "gpt-4o-mini", "p");
  await embedText("http://localhost:11434", "text-embedding-3-small", "hello");
  // recordUsage is fire-and-forget — give the append a beat to land.
  await new Promise((r) => setTimeout(r, 200));

  const rows = readFileSync(join(dataDir, "llm-usage.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const extract = rows.find((r) => r.role === "extract");
  assert.equal(extract.provider, "openai");
  assert.equal(extract.model, "gpt-4o-mini");
  assert.equal(extract.promptTokens, 100);
  assert.equal(extract.completionTokens, 25);
  const embed = rows.find((r) => r.role === "embed");
  assert.equal(embed.promptTokens, 7);
  assert.ok(extract.at && embed.at, "rows carry timestamps");
});

test("a store built with an explicit dataDir routes usage rows there, not to the env dataDir", async () => {
  // Regression: recordUsage used to resolve MEMORY_MANAGER_DATA_DIR at call time, so a mock-LLM
  // test store with an explicit dataDir appended usage rows into the REAL user store.
  const storeDir = mkdtempSync(join(tmpdir(), "test-llm-usage-store-"));
  cleanups.push(() => rmSync(storeDir, { recursive: true, force: true }));
  const { MemoryStore } = await import("../dist/store.js");
  new MemoryStore({ dataDir: storeDir, ollamaHost: "http://127.0.0.1:1", embedModel: "nomic-embed-text", obsidianFolder: "x", repoMemoryFolder: ".memory/agent", graphifyDir: join(storeDir, "graphify"), hookMode: "smart", minScore: 0 });
  const { generateJson } = await import("../dist/ollama.js");
  await generateJson("http://localhost:11434", "gpt-4o-mini", "p"); // env still points the openai mock via SELF_IMPROVE_* set above
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(readFileSync(join(storeDir, "llm-usage.jsonl"), "utf8").includes('"extract"'), "usage must land in the store's own dataDir");
});

test("dashboard aggregates usage into 24h and all-time buckets per role/provider", async () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  writeFileSync(join(dataDir, "llm-usage.jsonl"), [
    JSON.stringify({ at: iso(now - 48 * 3600e3), role: "extract", provider: "ollama", model: "ornith:9b", promptTokens: 1000, completionTokens: 200 }),
    JSON.stringify({ at: iso(now - 3600e3), role: "extract", provider: "openai", model: "gpt-4o-mini", promptTokens: 100, completionTokens: 25 }),
    JSON.stringify({ at: iso(now - 60e3), role: "embed", provider: "openai", model: "text-embedding-3-small", promptTokens: 7 })
  ].join("\n") + "\n", "utf8");

  const { loadConfig } = await import("../dist/config.js");
  const { createDashboard } = await import("../dist/dashboard.js");
  const server = createDashboard(loadConfig());
  cleanups.push(() => new Promise((r) => server.close(r)));
  const port = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
  const state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();

  const total = state.usage.total.find((b) => b.role === "extract" && b.provider === "ollama");
  assert.equal(total.promptTokens, 1000);
  assert.equal(total.calls, 1);
  assert.ok(!state.usage.last24h.some((b) => b.provider === "ollama"), "48h-old row must not count in 24h");
  const recent = state.usage.last24h.find((b) => b.role === "extract" && b.provider === "openai");
  assert.equal(recent.promptTokens, 100);
  assert.equal(recent.completionTokens, 25);
  const embed24 = state.usage.last24h.find((b) => b.role === "embed");
  assert.equal(embed24.promptTokens, 7);
});
