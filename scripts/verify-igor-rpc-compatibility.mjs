#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { IgorClient } from "../dist/igor-client.js";
import {
  IGOR_RPC_CORPUS_DIGEST,
  IGOR_RPC_ERROR_CODES,
  IGOR_RPC_PROTOCOL_MAJOR,
  IGOR_RPC_REQUIRED_CAPABILITIES,
  IGOR_RPC_SCHEMA_DIGEST,
  IGOR_RPC_UNFINISHED_FRAME_BACKSTOP_BYTES,
  IgorProtocolError,
  IgorRpcFrameDecoder,
  encodeIgorRpcFrame,
} from "../dist/igor-protocol.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const vendorRoot = join(root, "vendor", "igor");
const corpusRoot = join(vendorRoot, "protocol-corpus", "rpc", "v1");
const bundle = join(vendorRoot, "igor.mjs");
const corpusManifest = JSON.parse(readFileSync(join(corpusRoot, "manifest.json"), "utf8"));
const fixtures = JSON.parse(
  readFileSync(join(corpusRoot, "fixtures", "conformance.json"), "utf8"),
);
const cases = new Map(fixtures.cases.map((entry) => [entry.id, entry]));
const tempRoots = [];

function tempRoot(label) {
  const path = mkdtempSync(join(tmpdir(), label));
  tempRoots.push(path);
  return path;
}

function isolatedEnvironment(home) {
  const config = join(home, "config");
  const data = join(home, "data");
  const state = join(home, "state");
  const appData = join(home, "appdata");
  const localAppData = join(home, "localappdata");
  const temporary = join(home, "tmp");
  for (const path of [config, data, state, appData, localAppData, temporary]) {
    mkdirSync(path, { recursive: true });
  }
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
    NO_COLOR: "1",
    IGOR_ALLOW_PLAINTEXT_MANAGED_ACCOUNTS: "1",
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
    ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
  };
}

function materialize(value) {
  if (value === "$SCHEMA_DIGEST") return IGOR_RPC_SCHEMA_DIGEST;
  if (value === "$REQUIRED_CAPABILITIES") return [...IGOR_RPC_REQUIRED_CAPABILITIES];
  if (Array.isArray(value)) return value.map(materialize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, materialize(child)]),
    );
  }
  return value;
}

function corpusCase(id) {
  const entry = cases.get(id);
  assert(entry, `canonical Igor RPC corpus is missing ${id}`);
  return entry;
}

function verifyCorpusReceipt() {
  assert.equal(fixtures.protocol_major, IGOR_RPC_PROTOCOL_MAJOR);
  assert.equal(corpusManifest.protocol_major, IGOR_RPC_PROTOCOL_MAJOR);
  assert.equal(corpusManifest.schema_digest, IGOR_RPC_SCHEMA_DIGEST);
  assert.equal(corpusManifest.corpus_digest, IGOR_RPC_CORPUS_DIGEST);
  assert.equal(
    corpusManifest.unfinished_frame_backstop_bytes,
    IGOR_RPC_UNFINISHED_FRAME_BACKSTOP_BYTES,
  );
  assert.deepEqual(
    [...corpusManifest.required_capabilities].sort(),
    [...IGOR_RPC_REQUIRED_CAPABILITIES].sort(),
  );
  assert.deepEqual(
    [...corpusManifest.error_codes].sort(),
    [...IGOR_RPC_ERROR_CODES].sort(),
  );

  const methodCase = corpusCase("methods.canonical-examples");
  assert.deepEqual(
    methodCase.input.method_examples.map((example) => example.method).sort(),
    [...corpusManifest.methods].sort(),
  );
  const secretCase = corpusCase("security.secret-sentinels");
  const publicOutput = JSON.stringify({
    server_frames: secretCase.input.server_frames,
    stderr: secretCase.input.stderr,
  });
  for (const sentinel of secretCase.secret_sentinels) {
    assert.equal(publicOutput.includes(sentinel), false);
  }
}

function verifyFramingCases() {
  for (const id of [
    "framing.fragmented",
    "framing.coalesced",
    "framing.malformed",
    "framing.unfinished",
    "framing.unfinished-backstop",
    "framing.batch-unsupported",
  ]) {
    const entry = corpusCase(id);
    const decoder = new IgorRpcFrameDecoder();
    const frames = [];
    let failure;
    try {
      if (entry.input.repeat) {
        decoder.push(
          entry.input.repeat.repeat(
            IGOR_RPC_UNFINISHED_FRAME_BACKSTOP_BYTES
              + Number(entry.input.bytes_over_backstop ?? 0),
          ),
        );
      } else {
        for (const chunk of entry.input.chunks ?? []) frames.push(...decoder.push(chunk));
      }
      if (entry.input.finish) decoder.finish();
    } catch (error) {
      failure = error;
    }
    if (entry.expect.error_code) {
      assert(failure instanceof IgorProtocolError, `${id} must fail as IgorProtocolError`);
      assert.equal(failure.code, entry.expect.error_code);
      continue;
    }
    assert.equal(failure, undefined);
    assert.equal(frames.length, entry.expect.frame_count);
    if (entry.expect.ids) assert.deepEqual(frames.map((frame) => frame.id), entry.expect.ids);
    if (entry.expect.text) assert.equal(frames[0]?.result?.text, entry.expect.text);
  }
}

function startRawHost(workspace, env) {
  const child = spawn(process.execPath, [bundle, "rpc", "--stdio"], {
    cwd: workspace,
    env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const decoder = new IgorRpcFrameDecoder();
  const queued = [];
  const waiters = [];
  let stderr = "";
  let terminalError;

  const settleWaiter = () => {
    while (queued.length > 0 && waiters.length > 0) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(queued.shift());
    }
  };
  const fail = (error) => {
    terminalError = error instanceof Error ? error : new Error(String(error));
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      waiter.reject(terminalError);
    }
  };
  child.stdout.on("data", (chunk) => {
    try {
      queued.push(...decoder.push(chunk));
      settleWaiter();
    } catch (error) {
      fail(error);
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.once("error", fail);
  child.once("close", (code, signal) => {
    if (waiters.length > 0 || (code && code !== 0)) {
      fail(new Error(`vendored Igor exited code=${code} signal=${signal}: ${stderr}`));
    }
  });

  return {
    send(frame) {
      child.stdin.write(encodeIgorRpcFrame(frame));
    },
    next(label = "response", timeoutMs = 10_000) {
      if (queued.length > 0) return Promise.resolve(queued.shift());
      if (terminalError) return Promise.reject(terminalError);
      return new Promise((resolvePromise, reject) => {
        const waiter = {
          resolve: resolvePromise,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error(`timed out waiting for ${label} from vendored Igor: ${stderr}`));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
    async expectQuiet(timeoutMs = 100) {
      if (queued.length > 0) {
        throw new Error(`unexpected extra Igor frame: ${JSON.stringify(queued[0])}`);
      }
      await new Promise((resolvePromise, reject) => {
        const waiter = {
          resolve: (frame) => reject(
            new Error(`unexpected extra Igor frame: ${JSON.stringify(frame)}`),
          ),
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            resolvePromise();
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
    async close() {
      if (!child.stdin.destroyed) child.stdin.end();
      await new Promise((resolvePromise) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolvePromise();
          return;
        }
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolvePromise();
        }, 1_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });
    },
  };
}

async function initializeRaw(host) {
  const request = materialize(corpusCase("initialize.compatible").input.frames[0]);
  host.send(request);
  const response = await host.next("initialize.compatible").catch((error) => {
    throw new Error(`initialize.compatible: ${error.message}`, { cause: error });
  });
  assert.equal(response.id, request.id);
  assert.equal(response.result?.protocol_major, IGOR_RPC_PROTOCOL_MAJOR);
  assert.equal(response.result?.schema_digest, IGOR_RPC_SCHEMA_DIGEST);
  assert.deepEqual(
    [...response.result.capabilities].sort(),
    [...IGOR_RPC_REQUIRED_CAPABILITIES].sort(),
  );
  return response;
}

async function verifyRealProcessFailures(env) {
  for (const id of [
    "negotiation.pre-initialize",
    "negotiation.incompatible-major",
    "negotiation.incompatible-digest",
    "negotiation.missing-capability",
  ]) {
    const workspace = tempRoot("mm-igor-rpc-negotiation-");
    const host = startRawHost(workspace, env);
    try {
      const entry = corpusCase(id);
      host.send(materialize(entry.input.frames[0]));
      const response = await host.next(id).catch((error) => {
        throw new Error(`${id}: ${error.message}`, { cause: error });
      });
      assert.equal(response.error?.data?.code, entry.expect.error_code);
      assert.equal(typeof response.error?.data?.retryable, "boolean");
      await host.expectQuiet();
    } finally {
      await host.close();
    }
  }
}

async function verifyRealProcessSession(env) {
  const workspace = tempRoot("mm-igor-rpc-real-");
  const host = startRawHost(workspace, env);
  try {
    await initializeRaw(host);

    const reuseCase = corpusCase("requests.sequential-id-reuse");
    const [accountRequest, catalogRequest] = materialize(reuseCase.input.frames);
    assert.equal(reuseCase.input.first_terminal_before_second_request, true);
    assert.equal(accountRequest.id, catalogRequest.id);

    const reuseTerminals = [];
    host.send(accountRequest);
    const accounts = await host.next("sequential ID reuse: account.list");
    reuseTerminals.push(accounts);
    assert.equal(accounts.id, accountRequest.id);
    assert(Array.isArray(accounts.result?.data));
    assert.equal(accounts.result.data.length, 0);

    host.send(catalogRequest);
    const catalog = await host.next("sequential ID reuse: catalog.get");
    reuseTerminals.push(catalog);
    assert.equal(catalog.id, catalogRequest.id);
    assert(Array.isArray(catalog.result?.data?.models));
    assert.equal(reuseTerminals.length, reuseCase.expect.terminal_count);
    await host.expectQuiet();

    for (const id of ["requests.unknown-method", "requests.unknown-enum"]) {
      const entry = corpusCase(id);
      host.send(materialize(entry.input.frames[0]));
      const response = await host.next(id);
      assert.equal(response.error?.data?.code, entry.expect.error_code);
      assert.equal(typeof response.error?.code, "number");
      assert.equal(typeof response.error?.message, "string");
      assert.equal(typeof response.error?.data?.retryable, "boolean");
    }

    host.send({
      jsonrpc: "2.0",
      id: 12,
      method: "run.cancel",
      params: { request_id: 999_999 },
    });
    const cancel = await host.next("run.cancel");
    assert.equal(cancel.id, 12);
    assert.equal(
      Boolean(cancel.result) !== Boolean(cancel.error),
      true,
      "run.cancel must have exactly one terminal result",
    );
    await host.expectQuiet();

    host.send({
      jsonrpc: "2.0",
      id: 13,
      method: "run.start",
      params: {
        account_id: "missing-account",
        workspace,
        invocation: {
          revision: 1,
          caller_authority: "memory-manager/offline-tck",
          read_only: true,
          max_steps: 3,
        },
        input: "must not reach a provider",
      },
    });
    const missing = await host.next("run.start missing account");
    assert.equal(missing.id, 13);
    assert.equal(missing.error?.data?.code, "RPC_ACCOUNT_NOT_FOUND");
    await host.expectQuiet();
  } finally {
    await host.close();
  }
}

async function verifyProductionClient(env) {
  const workspace = tempRoot("mm-igor-client-real-");
  const keys = Object.keys(env);
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    const client = new IgorClient({ workspace, requestTimeoutMs: 10_000 });
    try {
      const accounts = await client.listAccounts();
      assert.equal(accounts.data.length, 0);
      const catalog = await client.getCatalog();
      assert(Array.isArray(catalog.models));
    } finally {
      await client.close();
    }
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

try {
  verifyCorpusReceipt();
  verifyFramingCases();
  const isolatedHome = tempRoot("mm-igor-rpc-home-");
  const env = isolatedEnvironment(isolatedHome);
  await verifyRealProcessFailures(env);
  await verifyRealProcessSession(env);
  await verifyProductionClient(env);
  process.stdout.write(
    `TypeScript Igor RPC compatibility passed: ${IGOR_RPC_PROTOCOL_MAJOR} ${IGOR_RPC_SCHEMA_DIGEST}.\n`,
  );
} finally {
  for (const path of tempRoots.reverse()) {
    rmSync(path, { recursive: true, force: true });
  }
}
