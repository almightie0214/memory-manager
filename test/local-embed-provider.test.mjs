// Local embed provider: transformers stays lazy, reads only dataDir/models, and never downloads at runtime.
// Run: node --test test/local-embed-provider.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "test-local-embed-provider-"));
after(() => rmSync(dataDir, { recursive: true, force: true }));
process.env.MEMORY_MANAGER_DATA_DIR = dataDir;

test("local embed uses the configured model and a dataDir-owned cache without fetch", async () => {
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ embedProvider: "local" }), "utf8");
  const { loadConfig } = await import("../dist/config.js");
  const { DEFAULT_LOCAL_EMBED_MODEL } = await import("../dist/settings.js");
  const { embedText, providerFor, setLlmDataDir, setLocalEmbeddingFactoryForTest } = await import("../dist/ollama.js");
  const config = loadConfig();
  assert.equal(config.embedModel, DEFAULT_LOCAL_EMBED_MODEL, "local provider defaults to the ONNX nomic model");
  assert.equal(providerFor("embed"), "local");
  setLlmDataDir(dataDir);

  let factoryArgs;
  let invocation;
  setLocalEmbeddingFactoryForTest(async (model, cacheDir) => {
    factoryArgs = { model, cacheDir };
    return async (text, options) => {
      invocation = { text, options };
      return { data: new Float32Array([0.1, 0.2, 0.3]) };
    };
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("runtime local embedding must not fetch"); };
  try {
    const embedding = await embedText("http://localhost:11434", config.embedModel, "remember this");
    assert.equal(embedding.length, 3);
    assert.ok(Math.abs(embedding[0] - 0.1) < 1e-6);
    assert.ok(Math.abs(embedding[1] - 0.2) < 1e-6);
    assert.ok(Math.abs(embedding[2] - 0.3) < 1e-6);
  } finally {
    globalThis.fetch = originalFetch;
    setLocalEmbeddingFactoryForTest();
  }
  assert.deepEqual(factoryArgs, { model: DEFAULT_LOCAL_EMBED_MODEL, cacheDir: join(dataDir, "models") });
  assert.deepEqual(invocation, { text: "remember this", options: { pooling: "mean", normalize: true } });
});

test("local embed cache miss gives setup guidance and never falls through to a download", async () => {
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ embedProvider: "local" }), "utf8");
  const { embedText, OllamaError, setLlmDataDir, setLocalEmbeddingFactoryForTest } = await import("../dist/ollama.js");
  setLlmDataDir(dataDir);
  let factoryCalls = 0;
  setLocalEmbeddingFactoryForTest(async () => {
    factoryCalls += 1;
    throw new Error("`env.allowRemoteModels=false` and file was not found locally");
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("runtime local embedding must not fetch"); };
  try {
    await assert.rejects(embedText("http://localhost:11434", "nomic-ai/nomic-embed-text-v1.5", "remember this"), (err) => {
      assert.ok(err instanceof OllamaError);
      assert.ok(err.retryable, "setup-required cache misses must preserve queued work");
      assert.match(err.message, /not cached|cache/i);
      assert.match(err.message, /enable_local_embedding/);
      assert.match(err.message, /download/i);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
    setLocalEmbeddingFactoryForTest();
  }
  assert.equal(factoryCalls, 1);
});

test("local embed respects the caller deadline even when inference cannot be cancelled", async () => {
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ embedProvider: "local" }), "utf8");
  const { embedText, OllamaError, setLlmDataDir, setLocalEmbeddingFactoryForTest } = await import("../dist/ollama.js");
  setLlmDataDir(dataDir);
  setLocalEmbeddingFactoryForTest(async () => async () => new Promise(() => {}));
  try {
    await assert.rejects(embedText("http://localhost:11434", "local-model", "remember this", 10), (err) => {
      assert.ok(err instanceof OllamaError);
      assert.match(err.message, /Local embedding timed out/);
      assert.equal(err.retryable, false);
      return true;
    });
  } finally {
    setLocalEmbeddingFactoryForTest();
  }
});

test("local embed shares one deadline across pipeline initialization and inference", async () => {
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ embedProvider: "local" }), "utf8");
  const { embedText, OllamaError, setLlmDataDir, setLocalEmbeddingFactoryForTest } = await import("../dist/ollama.js");
  setLlmDataDir(dataDir);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  setLocalEmbeddingFactoryForTest(async () => {
    await wait(20);
    return async () => {
      await wait(30);
      return { data: [0.1] };
    };
  });
  try {
    await assert.rejects(embedText("http://localhost:11434", "local-model", "remember this", 40), (err) => {
      assert.ok(err instanceof OllamaError);
      assert.match(err.message, /Local embedding timed out/);
      return true;
    });
  } finally {
    setLocalEmbeddingFactoryForTest();
  }
});

test("local inference errors are non-retryable and retain their cause", async () => {
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ embedProvider: "local" }), "utf8");
  const { embedText, OllamaError, setLlmDataDir, setLocalEmbeddingFactoryForTest } = await import("../dist/ollama.js");
  setLlmDataDir(dataDir);
  setLocalEmbeddingFactoryForTest(async () => async () => { throw new Error("ONNX runtime incompatible"); });
  try {
    await assert.rejects(embedText("http://localhost:11434", "local-model", "remember this"), (err) => {
      assert.ok(err instanceof OllamaError);
      assert.equal(err.retryable, false);
      assert.match(err.message, /Local embedding inference failed/);
      assert.match(err.message, /ONNX runtime incompatible/);
      assert.equal(err.cause?.message, "ONNX runtime incompatible");
      return true;
    });
  } finally {
    setLocalEmbeddingFactoryForTest();
  }
});

test("actual transformers cache miss is offline before any fetch", async () => {
  const emptyDataDir = mkdtempSync(join(tmpdir(), "test-local-embed-empty-cache-"));
  writeFileSync(join(emptyDataDir, "settings.json"), JSON.stringify({ embedProvider: "local" }), "utf8");
  const { embedText, OllamaError, setLlmDataDir, setLocalEmbeddingFactoryForTest } = await import("../dist/ollama.js");
  setLocalEmbeddingFactoryForTest();
  setLlmDataDir(emptyDataDir);
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("cache miss must not fetch");
  };
  try {
    await assert.rejects(embedText("http://localhost:11434", "nomic-ai/nomic-embed-text-v1.5", "remember this"), (err) => {
      assert.ok(err instanceof OllamaError);
      assert.ok(err.retryable);
      assert.match(err.message, /not cached/);
      assert.match(err.message, /enable_local_embedding/);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
    setLlmDataDir(dataDir);
    rmSync(emptyDataDir, { recursive: true, force: true });
  }
  assert.equal(fetchCalls, 0, "transformers must reject a cache miss before opening a fetch");
});

test("settings accept local only for the embed role", async () => {
  const { parseSettings } = await import("../dist/settings.js");
  assert.deepEqual(parseSettings({ embedProvider: "local" }), { settings: { embedProvider: "local" }, errors: [] });
  assert.match(parseSettings({ extractProvider: "local" }).errors[0], /ollama.*openai.*igor/);
});

test("the local environment provider gets the ONNX nomic default model", async () => {
  writeFileSync(join(dataDir, "settings.json"), "{}", "utf8");
  process.env.SELF_IMPROVE_EMBED_PROVIDER = "local";
  try {
    const { loadConfig } = await import("../dist/config.js");
    const { DEFAULT_LOCAL_EMBED_MODEL } = await import("../dist/settings.js");
    assert.equal(loadConfig().embedModel, DEFAULT_LOCAL_EMBED_MODEL);
  } finally {
    delete process.env.SELF_IMPROVE_EMBED_PROVIDER;
  }
});

test("dashboard settings offers local as an embed-only provider", async () => {
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ embedProvider: "local" }), "utf8");
  const { loadConfig } = await import("../dist/config.js");
  const { createDashboard } = await import("../dist/dashboard.js");
  const server = createDashboard(loadConfig());
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  try {
    const html = await (await fetch(`http://127.0.0.1:${port}`)).text();
    assert.match(html, /<option value="local">local<\/option>/);
    const extractSelect = html.match(/<select id="s-extract-provider">([\s\S]*?)<\/select>/)?.[1] ?? "";
    assert.doesNotMatch(extractSelect, /value="local"/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
