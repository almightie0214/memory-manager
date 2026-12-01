// settings.json overlay (src/settings.ts) + dashboard settings API + timezone rendering state.
// Run: node --test test/settings.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

const cleanups = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

const dataDir = mkdtempSync(join(tmpdir(), "test-settings-"));
cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
process.env.MEMORY_MANAGER_DATA_DIR = dataDir;
process.env.NODE_ENV = "test";
process.env.MM_IGOR_TEST_BUNDLE = new URL("./fixtures/fake-igor-rpc.mjs", import.meta.url).pathname
  .replace(/^\/([A-Za-z]:\/)/, "$1");
process.env.MM_IGOR_TEST_WORKSPACE = dataDir;
writeFileSync(join(dataDir, "fake-igor-config.json"), JSON.stringify({
  accounts: [{
    account_id: "acc-settings",
    provider: "codex",
    label: "settings",
    principal: "PRINCIPAL_MUST_NOT_REACH_BROWSER",
  }],
}), "utf8");

test("settings.json wins over env for provider routing and models", async () => {
  // Mock OpenAI endpoint on loopback — settings routes there with NO provider env set.
  const seen = [];
  const mock = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      // Bodyless probes (the dashboard's GET /models) must not crash the mock mid-suite.
      seen.push({ url: req.url, body: body ? JSON.parse(body) : {} });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":1}' } }] }));
    });
  });
  cleanups.push(() => new Promise((r) => mock.close(r)));
  const port = await new Promise((r) => mock.listen(0, "127.0.0.1", () => r(mock.address().port)));

  delete process.env.SELF_IMPROVE_EXTRACT_PROVIDER;
  process.env.SELF_IMPROVE_EXTRACT_MODEL = "env-model";
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({
    extractProvider: "openai",
    openaiBaseUrl: `http://127.0.0.1:${port}/v1`,
    extractModel: "settings-model",
    timezone: "Asia/Seoul"
  }), "utf8");

  const { generateJson } = await import("../dist/ollama.js");
  assert.deepEqual(await generateJson("http://localhost:11434", "m", "p"), { ok: 1 });
  assert.equal(seen[0].url, "/v1/chat/completions", "settings.extractProvider must route without env");

  const { loadConfig } = await import("../dist/config.js");
  assert.equal(loadConfig().extractModel, "settings-model", "settings model must beat env model");
});

test("dashboard settings API: GET reflects, POST persists, guards hold", async () => {
  const { loadConfig } = await import("../dist/config.js");
  const { createDashboard } = await import("../dist/dashboard.js");
  const server = createDashboard(loadConfig());
  cleanups.push(() => new Promise((r) => server.close(r)));
  const port = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
  const base = `http://127.0.0.1:${port}`;

  const got = await (await fetch(`${base}/api/settings`)).json();
  assert.equal(got.settings.extractProvider, "openai");
  assert.equal(got.settings.timezone, undefined, "legacy timezone key in the file is ignored, not an error");
  assert.equal(got.igorAccounts.state, "ready");
  assert.equal(got.igorAccounts.data[0].accountId, "acc-settings");
  assert.equal("principal" in got.igorAccounts.data[0], false);
  assert.doesNotMatch(JSON.stringify(got), /PRINCIPAL_MUST_NOT_REACH_BROWSER/);

  // POST persists and comes back effective. reviewModel rides the same model-name validation.
  const post = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ extractProvider: "ollama", extractModel: "ornith:9b", reviewModel: "review-model" })
  });
  assert.equal(post.status, 200);
  const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
  assert.equal(saved.extractProvider, "ollama");
  assert.equal(saved.reviewModel, "review-model");
  assert.equal(saved.openaiBaseUrl, undefined, "POST body replaces the settings document (absent = unset)");

  // Invalid field → 400, file untouched.
  const bad = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reviewModel: 5 })
  });
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).reviewModel, "review-model");

  // Trust boundary: no-preflight content types and foreign origins are refused.
  const plain = await fetch(`${base}/api/settings`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(plain.status, 403, "text/plain POST must be refused (CSRF without preflight)");
  const evil = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ timezone: "UTC" })
  });
  assert.equal(evil.status, 403, "cross-origin POST must be refused");

  // /api/state carries the system timezone for client-side rendering (no setting — always system).
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test("settings accept required Igor account IDs and ignore legacy igorProvider without migrating it", async () => {
  const { parseSettings } = await import("../dist/settings.js");
  assert.deepEqual(parseSettings({
    extractProvider: "igor",
    igorAccountId: "  acc-full-value  ",
    igorProvider: "claude",
  }), {
    settings: {
      extractProvider: "igor",
      igorAccountId: "acc-full-value",
    },
    errors: [],
  });
  assert.match(
    parseSettings({ igorAccountId: 42 }).errors.join("\n"),
    /igorAccountId must be a non-empty string/,
  );
});

test("settings payload lists openai models for the dropdowns when the provider is reachable", async () => {
  const mock = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models" && req.method === "GET") {
      res.end(JSON.stringify({ data: [{ id: "gpt-4o-mini" }, { id: "text-embedding-3-small" }] }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  cleanups.push(() => new Promise((r) => mock.close(r)));
  const mockPort = await new Promise((r) => mock.listen(0, "127.0.0.1", () => r(mock.address().port)));
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({
    extractProvider: "openai",
    openaiBaseUrl: `http://127.0.0.1:${mockPort}/v1`
  }), "utf8");

  const { loadConfig } = await import("../dist/config.js");
  const { createDashboard } = await import("../dist/dashboard.js");
  const server = createDashboard(loadConfig());
  cleanups.push(() => new Promise((r) => server.close(r)));
  const port = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
  const payload = await (await fetch(`http://127.0.0.1:${port}/api/settings`)).json();
  assert.ok(payload.openaiModels.includes("gpt-4o-mini"), "openai /models ids must feed the model dropdown");
  assert.ok(Array.isArray(payload.igorModels), "igorModels is always an array (empty when igor is unavailable)");
  assert.ok(Array.isArray(payload.igorAccounts.data), "igorAccounts always exposes a typed view");
});
