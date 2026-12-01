// Consent-gated local embedding setup stays offline here: the downloader/pipeline is injected.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dataDir = mkdtempSync(join(tmpdir(), "test-local-embed-setup-"));
after(() => rmSync(dataDir, { recursive: true, force: true }));

test("local embedding setup gives download guidance without consent and changes nothing", async () => {
  const { setupLocalEmbedding } = await import("../dist/local-embed-setup.js");
  let called = false;
  const result = await setupLocalEmbedding({
    dataDir,
    consent: false,
    factory: async () => {
      called = true;
      throw new Error("must not download without consent");
    }
  });

  assert.equal(result.configured, false);
  assert.match(result.message, /nomic-ai\/nomic-embed-text-v1\.5/);
  assert.match(result.message, /140 MB/);
  assert.match(result.message, /data do not leave this machine/i);
  assert.equal(called, false);
  assert.equal(existsSync(join(dataDir, "settings.json")), false);
});

test("enable_local_embedding MCP tool returns guidance without consent", async () => {
  const mcpDir = mkdtempSync(join(tmpdir(), "test-local-embed-mcp-"));
  const client = new Client({ name: "local-embed-test", version: "0.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(process.cwd(), "dist", "index.js")], env: { ...process.env, MEMORY_MANAGER_DATA_DIR: mcpDir } });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "enable_local_embedding", arguments: { model: "unannounced/large-model" } });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /explicit consent/i);
    assert.match(result.content[0].text, /nomic-ai\/nomic-embed-text-v1\.5/);
    assert.doesNotMatch(result.content[0].text, /unannounced\/large-model/);
    assert.equal(existsSync(join(mcpDir, "settings.json")), false);
  } finally {
    await client.close();
    rmSync(mcpDir, { recursive: true, force: true });
  }
});

test("setup:local-embed refuses non-interactive setup without --yes and writes nothing", () => {
  const cliDir = mkdtempSync(join(tmpdir(), "test-local-embed-cli-"));
  try {
    const result = spawnSync(process.execPath, [join(process.cwd(), "dist", "setup-local-embed.js")], {
      env: { ...process.env, MEMORY_MANAGER_DATA_DIR: cliDir },
      encoding: "utf8"
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /explicit consent/i);
    assert.match(result.stderr, /requires --yes/i);
    assert.equal(existsSync(join(cliDir, "settings.json")), false);
  } finally {
    rmSync(cliDir, { recursive: true, force: true });
  }
});

test("local embedding setup downloads, smokes, then atomically records local settings", async () => {
  const setupDir = mkdtempSync(join(tmpdir(), "test-local-embed-success-"));
  writeFileSync(join(setupDir, "settings.json"), JSON.stringify({ extractProvider: "igor" }), "utf8");
  const { setupLocalEmbedding } = await import("../dist/local-embed-setup.js");
  const transformers = await import("@huggingface/transformers");
  const priorCacheDir = transformers.env.cacheDir;
  const priorRemoteModels = transformers.env.allowRemoteModels;
  transformers.env.cacheDir = "sentinel-cache";
  transformers.env.allowRemoteModels = false;
  const runtimeConfig = { embedModel: "nomic-embed-text" };
  let factoryArgs;
  let smokeArgs;
  try {
    const result = await setupLocalEmbedding({
      dataDir: setupDir,
      consent: true,
      runtimeConfig,
      factory: async (model, cacheDir) => {
        factoryArgs = { model, cacheDir };
        return async (text, options) => {
          smokeArgs = { text, options };
          return { data: [0.25, -0.5, 0.75] };
        };
      }
    });

    assert.equal(result.configured, true);
    assert.equal(result.dimensions, 3);
    assert.equal(runtimeConfig.embedModel, "nomic-ai/nomic-embed-text-v1.5", "the running store config uses the downloaded model immediately");
    assert.equal(transformers.env.allowRemoteModels, false, "setup restores runtime's no-download policy");
    assert.equal(transformers.env.cacheDir, "sentinel-cache", "setup restores the previous transformers cache directory");
    assert.deepEqual(factoryArgs, { model: "nomic-ai/nomic-embed-text-v1.5", cacheDir: join(setupDir, "models") });
    assert.deepEqual(smokeArgs, { text: "Local embedding setup smoke test.", options: { pooling: "mean", normalize: true } });
    assert.deepEqual(JSON.parse(readFileSync(join(setupDir, "settings.json"), "utf8")), {
      extractProvider: "igor", embedProvider: "local", embedModel: "nomic-ai/nomic-embed-text-v1.5"
    });
    assert.match(result.message, /dimensions: 3/);
  } finally {
    transformers.env.cacheDir = priorCacheDir;
    transformers.env.allowRemoteModels = priorRemoteModels;
    rmSync(setupDir, { recursive: true, force: true });
  }
});

test("local embedding setup leaves settings untouched when download or smoke fails", async () => {
  const setupDir = mkdtempSync(join(tmpdir(), "test-local-embed-failure-"));
  const settingsPath = join(setupDir, "settings.json");
  const initial = JSON.stringify({ embedProvider: "ollama", embedModel: "existing" });
  writeFileSync(settingsPath, initial, "utf8");
  const { setupLocalEmbedding } = await import("../dist/local-embed-setup.js");
  const transformers = await import("@huggingface/transformers");
  const priorCacheDir = transformers.env.cacheDir;
  const priorRemoteModels = transformers.env.allowRemoteModels;
  transformers.env.cacheDir = "failure-sentinel-cache";
  transformers.env.allowRemoteModels = false;
  try {
    await assert.rejects(
      setupLocalEmbedding({ dataDir: setupDir, consent: true, factory: async () => { throw new Error("download unavailable"); } }),
      /download unavailable/
    );
    assert.equal(readFileSync(settingsPath, "utf8"), initial);

    await assert.rejects(
      setupLocalEmbedding({ dataDir: setupDir, consent: true, factory: async () => async () => ({ data: [] }) }),
      /no finite embedding values/
    );
    assert.equal(readFileSync(settingsPath, "utf8"), initial);
    assert.equal(transformers.env.allowRemoteModels, false, "failed setup restores runtime's no-download policy");
    assert.equal(transformers.env.cacheDir, "failure-sentinel-cache", "failed setup restores the previous cache directory");
  } finally {
    transformers.env.cacheDir = priorCacheDir;
    transformers.env.allowRemoteModels = priorRemoteModels;
    rmSync(setupDir, { recursive: true, force: true });
  }
});
