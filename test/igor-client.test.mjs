import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import {
  IgorAccountSelectionError,
  IgorClient,
  IgorProtocolError,
  IgorRpcError,
  IgorTimeoutError,
  IgorTransportError,
} from "../dist/igor-client.js";
import {
  IGOR_RPC_PROTOCOL_MAJOR,
  IGOR_RPC_REQUIRED_CAPABILITIES,
  IGOR_RPC_SCHEMA_DIGEST,
} from "../dist/igor-protocol.js";

process.env.NODE_ENV = "test";

const fixture = new URL("./fixtures/fake-igor-rpc.mjs", import.meta.url).pathname
  .replace(/^\/([A-Za-z]:\/)/, "$1");
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(config = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "mm igor rpc "));
  roots.push(workspace);
  writeFileSync(join(workspace, "fake-igor-config.json"), JSON.stringify(config), "utf8");
  return {
    workspace,
    client: new IgorClient({
      bundlePath: fixture,
      workspace,
      requestTimeoutMs: 2_000,
      shutdownGraceMs: 50,
    }),
  };
}

function logs(workspace) {
  return readFileSync(join(workspace, "fake-igor-calls.jsonl"), "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("client rejects a relative workspace instead of resolving it against process.cwd()", () => {
  assert.throws(
    () => new IgorClient({ bundlePath: fixture, workspace: "relative-workspace" }),
    (error) => error instanceof IgorTransportError && /explicit absolute path/i.test(error.message),
  );
});

test("client launches absolute Node + bundle directly with a fixed minimal environment and exact initialize", async () => {
  const plaintextKey = "IGOR_ALLOW_PLAINTEXT_MANAGED_ACCOUNTS";
  const unexpectedKey = "IGOR_UNEXPECTED_TEST_SECRET";
  const previousPlaintext = process.env[plaintextKey];
  const previousUnexpected = process.env[unexpectedKey];
  process.env[plaintextKey] = "1";
  process.env[unexpectedKey] = "must-not-cross";
  try {
    const { client, workspace } = setup({ fragmentResponses: true, includeSecretAccount: true });
    try {
      const result = await client.listAccounts();
      assert.equal(result.state, "ready");
      assert.deepEqual(result.data, [{
        accountId: "acc-active",
        provider: "codex",
        label: "work",
      }], "the public projection must not retain secret-bearing fields");
      assert.equal(JSON.stringify(result).includes("workspace-opaque"), false);
      assert.equal(JSON.stringify(result).includes("principal"), false);
    } finally {
      await client.close();
    }

    const entries = logs(workspace);
    const start = entries.find((entry) => entry.kind === "start");
    const initialize = entries.find((entry) => entry.request?.method === "initialize")?.request;
    assert.ok(isAbsolute(start.execPath));
    assert.deepEqual(start.args, ["rpc", "--stdio"]);
    assert.deepEqual(initialize.params, {
      protocol_major: IGOR_RPC_PROTOCOL_MAJOR,
      schema_digest: IGOR_RPC_SCHEMA_DIGEST,
      capabilities: [...IGOR_RPC_REQUIRED_CAPABILITIES],
    });
    assert.ok(start.envKeys.includes(plaintextKey));
    assert.ok(!start.envKeys.includes(unexpectedKey));
    assert.ok(!start.envKeys.some((key) => /SELF_IMPROVE|TOKEN|API_KEY/i.test(key)));
  } finally {
    if (previousPlaintext === undefined) delete process.env[plaintextKey];
    else process.env[plaintextKey] = previousPlaintext;
    if (previousUnexpected === undefined) delete process.env[unexpectedKey];
    else process.env[unexpectedKey] = previousUnexpected;
  }
});

test("missing account fails before prompt transmission and never falls back", async () => {
  const { client, workspace } = setup({
    accounts: [{
      account_id: "acc-other",
      provider: "claude",
      label: "other",
      principal: "principal-other",
    }],
  });
  try {
    await assert.rejects(client.runExtraction({
      accountId: "acc-stale",
      model: "gpt-5.6-luna",
      prompt: "must never cross",
      timeoutMs: 1_000,
    }), (error) => {
      assert.ok(error instanceof IgorAccountSelectionError);
      assert.equal(error.retryable, true);
      return true;
    });
  } finally {
    await client.close();
  }
  const requests = logs(workspace).filter((entry) => entry.kind === "request").map((entry) => entry.request);
  assert.deepEqual(requests.map((request) => request.method), ["initialize", "account.list"]);
  assert.ok(!JSON.stringify(requests).includes("must never cross"));
});

test("last-known accounts in a stale view cannot authorize prompt transmission", async () => {
  const { client, workspace } = setup({ accountState: "stale" });
  try {
    await assert.rejects(client.runExtraction({
      accountId: "acc-active",
      model: "gpt-5.6-luna",
      prompt: "must remain local",
      timeoutMs: 1_000,
    }), IgorAccountSelectionError);
  } finally {
    await client.close();
  }
  const allRequests = logs(workspace).filter((entry) => entry.kind === "request");
  assert.deepEqual(allRequests.map((entry) => entry.request.method), ["initialize", "account.list"]);
  assert.ok(!JSON.stringify(allRequests).includes("must remain local"));
});

test("run extraction sends explicit account/workspace/read-only/model/max_steps and preserves latest usage", async () => {
  const { client, workspace } = setup({
    fragmentResponses: true,
    coalesceResponses: true,
    output: '{"한글":true}',
  });
  try {
    const result = await client.runExtraction({
      accountId: "acc-active",
      model: "gpt-5.6-luna",
      prompt: "extract",
      timeoutMs: 1_000,
    });
    assert.equal(result.output, '{"한글":true}');
    assert.equal(result.outcome, "completed");
    assert.deepEqual(result.usage, { input_tokens: 18, output_tokens: 5 });
  } finally {
    await client.close();
  }
  const run = logs(workspace).find((entry) => entry.request?.method === "run.start").request;
  assert.equal(run.params.account_id, "acc-active");
  assert.equal(run.params.workspace, workspace);
  assert.equal(run.params.input, "extract");
  assert.deepEqual(run.params.invocation, {
    revision: 1,
    caller_authority: "memory-manager/extraction-v1",
    model: "gpt-5.6-luna",
    read_only: true,
    max_steps: 3,
  });
});

test("max_steps terminal retains valid emitted output for caller-side JSON salvage", async () => {
  const { client } = setup({ outcome: "max_steps", output: '{"salvaged":true}' });
  try {
    const result = await client.runExtraction({
      accountId: "acc-active",
      model: "gpt-5.6-luna",
      prompt: "extract",
      timeoutMs: 1_000,
    });
    assert.equal(result.outcome, "max_steps");
    assert.equal(result.output, '{"salvaged":true}');
  } finally {
    await client.close();
  }
});

test("timeout sends cancellation, classifies TimeoutError, and terminates the owned process", async () => {
  const { client, workspace } = setup({ runMode: "timeout" });
  await client.listAccounts();
  await assert.rejects(client.runExtraction({
    accountId: "acc-active",
    model: "gpt-5.6-luna",
    prompt: "extract",
    timeoutMs: 100,
  }), (error) => {
    assert.ok(error instanceof IgorTimeoutError);
    assert.equal(error.name, "TimeoutError");
    return true;
  });
  await client.close();
  const entries = logs(workspace);
  assert.ok(entries.some((entry) => entry.request?.method === "run.cancel"));
  assert.ok(entries.some((entry) => entry.kind === "exit"));
});

test("EOF fails retryably without replaying the ambiguous run", async () => {
  const { client, workspace } = setup({ runMode: "eof" });
  await assert.rejects(client.runExtraction({
    accountId: "acc-active",
    model: "gpt-5.6-luna",
    prompt: "extract",
    timeoutMs: 1_000,
  }), (error) => {
    assert.ok(error instanceof IgorTransportError);
    assert.equal(error.retryable, true);
    return true;
  });
  await client.close();
  assert.equal(
    logs(workspace).filter((entry) => entry.request?.method === "run.start").length,
    1,
  );
});

test("typed RPC errors retain their canonical code and retryability", async () => {
  const { client } = setup({
    runError: {
      code: -32602,
      message: "provider is temporarily unavailable",
      data: {
        code: "RPC_RUN_ADMISSION_DENIED",
        retryable: true,
        details: { provider: "codex" },
      },
    },
  });
  try {
    await assert.rejects(client.runExtraction({
      accountId: "acc-active",
      model: "gpt-5.6-luna",
      prompt: "extract",
      timeoutMs: 1_000,
    }), (error) => {
      assert.ok(error instanceof IgorRpcError);
      assert.equal(error.code, "RPC_RUN_ADMISSION_DENIED");
      assert.equal(error.retryable, true);
      assert.deepEqual(error.details, { provider: "codex" });
      return true;
    });
  } finally {
    await client.close();
  }
});

test("malformed RPC error envelopes fail as protocol errors", async () => {
  const malformedErrors = [
    {
      code: "-32602",
      message: "wrong numeric code type",
      data: { code: "RPC_INVALID_PARAMS", retryable: false },
    },
    {
      code: -32602,
      message: 42,
      data: { code: "RPC_INVALID_PARAMS", retryable: false },
    },
    {
      code: -32602,
      message: "unknown domain code",
      data: { code: "RPC_NOT_CANONICAL", retryable: false },
    },
    {
      code: -32602,
      message: "wrong retryable type",
      data: { code: "RPC_INVALID_PARAMS", retryable: "false" },
    },
  ];
  for (const runError of malformedErrors) {
    const { client } = setup({ runError });
    try {
      await assert.rejects(client.runExtraction({
        accountId: "acc-active",
        model: "gpt-5.6-luna",
        prompt: "extract",
        timeoutMs: 1_000,
      }), IgorProtocolError);
    } finally {
      await client.close();
    }
  }
});

test("initialize rejects mismatched protocol major, digest, or required capabilities", async () => {
  for (const config of [
    { incompatibleMajor: true },
    { incompatibleDigest: true },
    { missingCapability: true },
  ]) {
    const { client } = setup(config);
    await assert.rejects(client.listAccounts(), (error) => {
      assert.ok(error instanceof IgorProtocolError);
      return true;
    });
    await client.close();
  }
});

test("parallel extraction owns one process per call and has no client-global cap", async () => {
  const first = setup({ output: '{"run":1}' });
  const second = setup({ output: '{"run":2}' });
  try {
    const [one, two] = await Promise.all([
      first.client.runExtraction({
        accountId: "acc-active",
        model: "gpt-5.6-luna",
        prompt: "one",
        timeoutMs: 1_000,
      }),
      second.client.runExtraction({
        accountId: "acc-active",
        model: "gpt-5.6-luna",
        prompt: "two",
        timeoutMs: 1_000,
      }),
    ]);
    assert.equal(one.output, '{"run":1}');
    assert.equal(two.output, '{"run":2}');
    const pids = new Set([
      ...logs(first.workspace),
      ...logs(second.workspace),
    ].filter((entry) => entry.kind === "start").map((entry) => entry.pid));
    assert.equal(pids.size, 2);
  } finally {
    await Promise.all([first.client.close(), second.client.close()]);
  }
});
