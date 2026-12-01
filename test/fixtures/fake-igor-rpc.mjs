import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const configPath = join(process.cwd(), "fake-igor-config.json");
const logPath = join(process.cwd(), "fake-igor-calls.jsonl");
const config = existsSync(configPath)
  ? JSON.parse(readFileSync(configPath, "utf8"))
  : {};

const log = (value) => {
  appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, ...value })}\n`);
};

log({
  kind: "start",
  execPath: process.execPath,
  cwd: process.cwd(),
  args: process.argv.slice(2),
  envKeys: Object.keys(process.env).sort(),
});

process.on("exit", (code) => {
  log({ kind: "exit", code });
});

const capabilities = [
  "account.lifecycle",
  "account.usage",
  "catalog.read",
  "session.list",
  "run.start",
  "run.input",
  "run.cancel",
  "run.resume",
  "streaming.notifications",
  "typed.errors",
  "interactions",
];
const schemaDigest =
  "d23b8fba87ac87f7dbca6a05cecf7f211251ab9938087445a76d1527f35a47dd";

function frame(value) {
  return `${JSON.stringify(value)}\n`;
}

function send(value) {
  const encoded = Buffer.from(frame(value), "utf8");
  if (config.fragmentResponses && encoded.length > 8) {
    const first = Math.min(7, encoded.length - 1);
    const second = Math.min(first + 5, encoded.length - 1);
    process.stdout.write(encoded.subarray(0, first));
    process.stdout.write(encoded.subarray(first, second));
    process.stdout.write(encoded.subarray(second));
    return;
  }
  process.stdout.write(encoded);
}

function sendMany(values) {
  if (config.coalesceResponses) {
    process.stdout.write(values.map(frame).join(""));
    return;
  }
  for (const value of values) send(value);
}

function accounts() {
  return config.accounts ?? [
    {
      account_id: "acc-active",
      provider: "codex",
      label: "work",
      principal: "workspace-opaque",
    },
  ];
}

let input = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, Buffer.from(chunk)]);
  while (true) {
    const newline = input.indexOf(0x0a);
    if (newline < 0) break;
    const raw = input.subarray(0, newline).toString("utf8").replace(/\r$/, "");
    input = input.subarray(newline + 1);
    if (!raw) continue;
    const request = JSON.parse(raw);
    log({ kind: "request", request });
    handle(request);
  }
});
process.stdin.on("end", () => {
  if (input.length > 0) log({ kind: "unfinished", bytes: input.length });
  process.exit(0);
});

function handle(request) {
  if (request.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocol_major: config.incompatibleMajor ? "igor.rpc/2" : "igor.rpc/1",
        schema_digest: config.incompatibleDigest ? "0".repeat(64) : schemaDigest,
        capabilities: config.missingCapability ? capabilities.slice(1) : capabilities,
        limits: {
          unfinished_frame_backstop_bytes: 8388608,
          unfinished_frame_backstop_negotiated: false,
          session_list_pagination: "unsupported",
        },
      },
    });
    return;
  }
  if (request.method === "account.list") {
    const data = accounts().map((account) =>
      config.includeSecretAccount
        ? { ...account, access_token: "must-not-cross-client-boundary" }
        : account
    );
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: { state: config.accountState ?? (data.length ? "ready" : "empty"), data },
    });
    return;
  }
  if (request.method === "catalog.get") {
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        state: "ready",
        data: {
          providers: [],
          models: [
            { id: "gpt-5.6-luna", provider: "codex", label: "GPT-5.6 Luna" },
          ],
        },
      },
    });
    return;
  }
  if (request.method === "run.cancel") {
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: { state: "ready", data: { cancelled: true } },
    });
    return;
  }
  if (request.method !== "run.start") return;
  if (config.runMode === "eof") {
    process.exit(0);
    return;
  }
  if (config.runMode === "timeout") return;
  if (config.runError) {
    send({
      jsonrpc: "2.0",
      id: request.id,
      error: config.runError,
    });
    return;
  }

  const output = config.output ?? '{"candidates":[]}';
  const midpoint = Math.max(1, Math.floor(output.length / 2));
  const outcome = config.outcome ?? "completed";
  sendMany([
    {
      jsonrpc: "2.0",
      method: "igor.event",
      params: {
        request_id: request.id,
        sequence: 1,
        event: { kind: "output", text: output.slice(0, midpoint) },
      },
    },
    {
      jsonrpc: "2.0",
      method: "igor.event",
      params: {
        request_id: request.id,
        sequence: 2,
        event: {
          kind: "usage",
          usage: { input_tokens: 12, output_tokens: 2 },
        },
      },
    },
    {
      jsonrpc: "2.0",
      method: "igor.event",
      params: {
        request_id: request.id,
        sequence: 3,
        event: { kind: "output", text: output.slice(midpoint) },
      },
    },
    {
      jsonrpc: "2.0",
      method: "igor.event",
      params: {
        request_id: request.id,
        sequence: 4,
        event: {
          kind: "usage",
          usage: { input_tokens: 18, output_tokens: 5 },
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: request.id,
      result: {
        session_id: "session-mm",
        outcome,
        usage: { input_tokens: 18, output_tokens: 5 },
      },
    },
  ]);
}
