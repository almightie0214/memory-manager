// External OpenAI-compatible provider routing for embedText/generateJson (src/ollama.ts).
// Imports dist/ — build first (npm test does via pretest).
// Run: node --test test/external-provider.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate from any real settings.json in the user's dataDir — settings win over env by design,
// so a stray file would hijack these env-driven assertions.
const dataDir = mkdtempSync(join(tmpdir(), "test-external-provider-"));
process.env.MEMORY_MANAGER_DATA_DIR = dataDir;
after(() => rmSync(dataDir, { recursive: true, force: true }));

const servers = [];
after(() => { for (const s of servers) s.close(); });

// Minimal OpenAI-compatible mock: /v1/embeddings and /v1/chat/completions on loopback.
function startMock() {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/embeddings") {
        res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }));
      } else if (req.url === "/v1/chat/completions") {
        res.end(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' } }] }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, seen }));
  });
}

test("openai provider routes embed + generate to the compatible endpoints", async () => {
  const { port, seen } = await startMock();
  process.env.SELF_IMPROVE_EMBED_PROVIDER = "openai";
  process.env.SELF_IMPROVE_EXTRACT_PROVIDER = "openai";
  process.env.SELF_IMPROVE_OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.SELF_IMPROVE_OPENAI_API_KEY = "sk-test";
  const { embedText, generateJson } = await import("../dist/ollama.js");

  const embedding = await embedText("http://localhost:11434", "text-embedding-3-small", "hello");
  assert.deepEqual(embedding, [0.1, 0.2, 0.3]);
  const embedCall = seen.find((c) => c.url === "/v1/embeddings");
  assert.equal(embedCall.auth, "Bearer sk-test", "API key must ride as a Bearer header.");
  assert.equal(embedCall.body.model, "text-embedding-3-small");
  assert.equal(embedCall.body.input, "hello");

  const parsed = await generateJson("http://localhost:11434", "gpt-4o-mini", "extract things", { num_ctx: 8192, num_predict: 2048 });
  assert.deepEqual(parsed, { candidates: [] });
  const chatCall = seen.find((c) => c.url === "/v1/chat/completions");
  assert.equal(chatCall.body.model, "gpt-4o-mini");
  assert.equal(chatCall.body.messages[0].content, "extract things");
  assert.equal(chatCall.body.max_tokens, 2048, "num_predict must map to max_tokens.");
  assert.equal(chatCall.body.num_ctx, undefined, "Ollama runtime options must not leak to OpenAI bodies.");
});

test("non-loopback base URL is blocked without SELF_IMPROVE_ALLOW_REMOTE_LLM", async () => {
  process.env.SELF_IMPROVE_EXTRACT_PROVIDER = "openai";
  process.env.SELF_IMPROVE_OPENAI_BASE_URL = "https://api.openai.com/v1";
  delete process.env.SELF_IMPROVE_ALLOW_REMOTE_LLM;
  const { generateJson, OllamaError } = await import("../dist/ollama.js");
  await assert.rejects(
    generateJson("http://localhost:11434", "gpt-4o-mini", "prompt"),
    (err) => {
      assert.ok(err instanceof OllamaError);
      assert.ok(err.retryable, "Boundary block must be retryable so queued windows survive a config fix.");
      assert.match(err.message, /SELF_IMPROVE_ALLOW_REMOTE_LLM/);
      return true;
    }
  );
});

test("fenced JSON from a compat model still parses", async () => {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '```json\n{"ok":true}\n```' } }] }));
  });
  servers.push(server);
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  process.env.SELF_IMPROVE_EXTRACT_PROVIDER = "openai";
  process.env.SELF_IMPROVE_OPENAI_BASE_URL = `http://127.0.0.1:${port}`;
  const { generateJson } = await import("../dist/ollama.js");
  assert.deepEqual(await generateJson("http://localhost:11434", "m", "p"), { ok: true });
});
