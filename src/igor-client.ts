import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  encodeIgorRpcFrame,
  IGOR_RPC_CORPUS_DIGEST,
  IGOR_RPC_PROTOCOL_MAJOR,
  IGOR_RPC_REQUIRED_CAPABILITIES,
  IGOR_RPC_SCHEMA_DIGEST,
  IGOR_RPC_UNFINISHED_FRAME_BACKSTOP_BYTES,
  IgorProtocolError,
  IgorRpcFrameDecoder,
  isIgorRpcErrorCode,
  isIgorJsonRpcId,
  isIgorRecord,
  parseIgorEventNotification,
  type IgorJsonRpcId,
  type IgorRpcEvent,
  type IgorRpcErrorCode,
  type IgorRpcFrame,
  type IgorRpcViewState,
} from "./igor-protocol.js";

export { IgorProtocolError };

const MINIMUM_NODE_MAJOR = 24;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 500;
const CALLER_AUTHORITY = "memory-manager/extraction-v1";
const VIEW_STATES = new Set<IgorRpcViewState>([
  "loading",
  "refreshing",
  "empty",
  "ready",
  "stale",
  "partial",
  "unavailable",
]);

const MINIMAL_ENV_KEYS = [
  "APPDATA",
  "COMSPEC",
  "HOME",
  "IGOR_ALLOW_PLAINTEXT_MANAGED_ACCOUNTS",
  "LANG",
  "LC_ALL",
  "LOCALAPPDATA",
  "NO_COLOR",
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "WINDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

export type IgorAccount = {
  accountId: string;
  provider: string;
  label: string;
};

export type IgorAccountList = {
  state: IgorRpcViewState;
  data: IgorAccount[];
};

export type IgorCatalogModel = {
  id: string;
  provider: string;
  label: string;
};

export type IgorCatalog = {
  state: IgorRpcViewState;
  models: IgorCatalogModel[];
};

export type IgorExtractionResult = {
  sessionId: string;
  outcome: "completed" | "cancelled" | "max_steps" | "failed";
  output: string;
  usage?: Record<string, unknown>;
};

export class IgorRpcError extends Error {
  constructor(
    message: string,
    public readonly code: IgorRpcErrorCode,
    public readonly retryable: boolean,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "IgorRpcError";
  }
}

function parseRpcErrorResponse(frame: IgorRpcFrame): IgorRpcError {
  const error = frame.error;
  if (!isIgorRecord(error)
    || !Number.isInteger(error.code)
    || typeof error.message !== "string"
    || !isIgorRecord(error.data)
    || !isIgorRpcErrorCode(error.data.code)
    || typeof error.data.retryable !== "boolean"
    || Object.hasOwn(frame, "result")) {
    throw new IgorProtocolError("Igor RPC error response is malformed.");
  }
  return new IgorRpcError(
    error.message,
    error.data.code,
    error.data.retryable,
    error.data.details,
  );
}

export class IgorTransportError extends IgorRpcError {
  constructor(message: string, public override readonly cause?: unknown) {
    super(message, "RPC_TRANSPORT_TERMINATED", true);
    this.name = "IgorTransportError";
  }
}

export class IgorTimeoutError extends IgorRpcError {
  constructor(message: string) {
    super(message, "RPC_CANCELLED", true);
    this.name = "TimeoutError";
  }
}

export class IgorAccountSelectionError extends IgorRpcError {
  constructor(accountId?: string) {
    super(
      accountId
        ? `Selected Igor account "${accountId}" is no longer active; reselect an account.`
        : "Select an active Igor account before extraction.",
      "RPC_ACCOUNT_NOT_FOUND",
      true,
    );
    this.name = "IgorAccountSelectionError";
  }
}

export type IgorClientOptions = {
  // Explicit bundle injection is a test-only seam. Production always verifies vendor/igor.
  bundlePath?: string;
  // Required at every boundary: extraction must never inherit the MM process cwd implicitly.
  workspace: string;
  requestTimeoutMs?: number;
  shutdownGraceMs?: number;
};

type PendingRequest = {
  method: string;
  expectedSequence: number;
  output: string;
  usage?: Record<string, unknown>;
  timer: NodeJS.Timeout;
  resolve: (value: RpcRequestResult) => void;
  reject: (error: Error) => void;
};

type RpcRequestResult = {
  result: unknown;
  output: string;
  usage?: Record<string, unknown>;
};

function positiveTimeout(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value as number) > 0
    ? Math.floor(value as number)
    : fallback;
}

function defaultBundlePath(): string {
  if (process.env.NODE_ENV === "test" && process.env.MM_IGOR_TEST_BUNDLE) {
    return resolve(process.env.MM_IGOR_TEST_BUNDLE);
  }
  return fileURLToPath(new URL("../vendor/igor/igor.mjs", import.meta.url));
}

function minimalEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of MINIMAL_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function validatePinnedBundle(bundlePath: string): void {
  const manifestPath = fileURLToPath(new URL("../vendor/igor/manifest.json", import.meta.url));
  if (!existsSync(manifestPath)) {
    throw new IgorTransportError("Pinned Igor runtime manifest is unavailable.");
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!isIgorRecord(parsed)) throw new Error("manifest is not an object");
    manifest = parsed;
  } catch (error) {
    throw new IgorTransportError("Pinned Igor runtime manifest is unreadable.", error);
  }
  const bundle = isIgorRecord(manifest.bundle) ? manifest.bundle : {};
  if (manifest.protocol_major !== IGOR_RPC_PROTOCOL_MAJOR
    || manifest.schema_digest !== IGOR_RPC_SCHEMA_DIGEST
    || manifest.corpus_digest !== IGOR_RPC_CORPUS_DIGEST
    || bundle.state !== "ready"
    || typeof bundle.sha256 !== "string") {
    throw new IgorTransportError(
      "Pinned Igor runtime manifest has no compatible committed bundle; run the deterministic sync after U5.",
    );
  }
  const actual = createHash("sha256").update(readFileSync(bundlePath)).digest("hex");
  if (actual !== bundle.sha256) {
    throw new IgorTransportError("Pinned Igor bundle digest does not match its committed sync receipt.");
  }
}

function validateExecutableInputs(
  bundlePath: string,
  workspace: string,
  verifyPinned: boolean,
): void {
  const nodeMajor = Number.parseInt(process.versions.node.split(".", 1)[0] ?? "", 10);
  if (!Number.isFinite(nodeMajor) || nodeMajor < MINIMUM_NODE_MAJOR) {
    throw new IgorTransportError(
      `Igor RPC requires Node.js ${MINIMUM_NODE_MAJOR} or newer; found ${process.versions.node}.`,
    );
  }
  if (!isAbsolute(process.execPath) || !existsSync(process.execPath)) {
    throw new IgorTransportError("The current Node.js executable is not an absolute existing path.");
  }
  if (!isAbsolute(bundlePath) || !existsSync(bundlePath) || !statSync(bundlePath).isFile()) {
    throw new IgorTransportError(
      `Pinned Igor bundle is unavailable at "${bundlePath}". Run the deterministic Igor sync after U5 publishes a committed bundle.`,
    );
  }
  if (lstatSync(bundlePath).isSymbolicLink()) {
    throw new IgorTransportError("Pinned Igor bundle must not be a symlink.");
  }
  if (verifyPinned) validatePinnedBundle(bundlePath);
  if (!isAbsolute(workspace) || !existsSync(workspace) || !statSync(workspace).isDirectory()) {
    throw new IgorTransportError(`Igor workspace is not an absolute existing directory: "${workspace}".`);
  }
}

function parseViewState(value: unknown): IgorRpcViewState {
  if (typeof value !== "string" || !VIEW_STATES.has(value as IgorRpcViewState)) {
    throw new IgorProtocolError("Igor RPC view state is invalid.");
  }
  return value as IgorRpcViewState;
}

function stringField(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string" || !value) {
    throw new IgorProtocolError(`Igor RPC field "${field}" must be a non-empty string.`);
  }
  return value;
}

export class IgorClient {
  private readonly bundlePath: string;
  private readonly workspace: string;
  private readonly requestTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly verifyPinnedBundle: boolean;
  private readonly decoder = new IgorRpcFrameDecoder();
  private readonly pending = new Map<IgorJsonRpcId, PendingRequest>();
  private readonly ignoredResponseIds = new Set<IgorJsonRpcId>();
  private child?: ChildProcessWithoutNullStreams;
  private startPromise?: Promise<void>;
  private nextRequestId = 1;
  private ended = false;
  private closing = false;
  private processClose?: Promise<void>;

  constructor(options: IgorClientOptions) {
    const testOverride = options.bundlePath !== undefined
      || (process.env.NODE_ENV === "test" && process.env.MM_IGOR_TEST_BUNDLE !== undefined);
    if (options.bundlePath !== undefined && process.env.NODE_ENV !== "test") {
      throw new IgorTransportError("Igor bundle overrides are allowed only in the deterministic test seam.");
    }
    if (typeof options.workspace !== "string"
      || !options.workspace.trim()
      || !isAbsolute(options.workspace)) {
      throw new IgorTransportError("Igor workspace must be supplied as an explicit absolute path.");
    }
    this.bundlePath = resolve(options.bundlePath ?? defaultBundlePath());
    this.verifyPinnedBundle = !testOverride;
    this.workspace = resolve(options.workspace);
    this.requestTimeoutMs = positiveTimeout(
      options.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.shutdownGraceMs = positiveTimeout(
      options.shutdownGraceMs,
      DEFAULT_SHUTDOWN_GRACE_MS,
    );
  }

  async listAccounts(timeoutMs = this.requestTimeoutMs): Promise<IgorAccountList> {
    const response = await this.request("account.list", {}, timeoutMs);
    if (!isIgorRecord(response.result)
      || !Array.isArray(response.result.data)) {
      throw new IgorProtocolError("Igor account.list result is malformed.");
    }
    const state = parseViewState(response.result.state);
    const data = response.result.data.map((entry): IgorAccount => {
      if (!isIgorRecord(entry)) {
        throw new IgorProtocolError("Igor account.list entry is malformed.");
      }
      // Principal is part of Igor's wire contract, so validate it, but MM neither needs nor exposes
      // it. The browser selection DTO is deliberately limited to label/provider/full account ID.
      stringField(entry, "principal");
      return {
        accountId: stringField(entry, "account_id"),
        provider: stringField(entry, "provider"),
        label: stringField(entry, "label"),
      };
    });
    return { state, data };
  }

  async getCatalog(timeoutMs = this.requestTimeoutMs): Promise<IgorCatalog> {
    const response = await this.request("catalog.get", {}, timeoutMs);
    if (!isIgorRecord(response.result)
      || !isIgorRecord(response.result.data)
      || !Array.isArray(response.result.data.models)) {
      throw new IgorProtocolError("Igor catalog.get result is malformed.");
    }
    const models = response.result.data.models.map((entry): IgorCatalogModel => {
      if (!isIgorRecord(entry)) {
        throw new IgorProtocolError("Igor catalog model is malformed.");
      }
      return {
        id: stringField(entry, "id"),
        provider: stringField(entry, "provider"),
        label: typeof entry.label === "string" && entry.label ? entry.label : stringField(entry, "id"),
      };
    });
    return { state: parseViewState(response.result.state), models };
  }

  async runExtraction(input: {
    accountId: string;
    model: string;
    prompt: string;
    timeoutMs?: number;
  }): Promise<IgorExtractionResult> {
    if (!input.accountId.trim()) throw new IgorAccountSelectionError();
    const timeoutMs = positiveTimeout(input.timeoutMs, this.requestTimeoutMs);
    const deadline = Date.now() + timeoutMs;
    const remaining = () => {
      const value = deadline - Date.now();
      if (value <= 0) throw new IgorTimeoutError(`Igor RPC extraction timed out after ${timeoutMs}ms.`);
      return value;
    };
    const catalog = await this.listAccounts(remaining());
    if (catalog.state !== "ready"
      || !catalog.data.some((account) => account.accountId === input.accountId)) {
      throw new IgorAccountSelectionError(input.accountId);
    }

    const response = await this.request("run.start", {
      account_id: input.accountId,
      workspace: this.workspace,
      invocation: {
        revision: 1,
        caller_authority: CALLER_AUTHORITY,
        model: input.model,
        read_only: true,
        max_steps: 3,
      },
      input: input.prompt,
    }, remaining());
    if (!isIgorRecord(response.result)) {
      throw new IgorProtocolError("Igor run.start result is malformed.");
    }
    const outcome = response.result.outcome;
    if (outcome !== "completed" && outcome !== "cancelled"
      && outcome !== "max_steps" && outcome !== "failed") {
      throw new IgorProtocolError("Igor run.start outcome is invalid.");
    }
    const terminalUsage = isIgorRecord(response.result.usage)
      ? response.result.usage
      : undefined;
    return {
      sessionId: stringField(response.result, "session_id"),
      outcome,
      output: typeof response.result.output === "string"
        ? response.result.output
        : response.output,
      ...(terminalUsage || response.usage
        ? { usage: terminalUsage ?? response.usage }
        : {}),
    };
  }

  async close(): Promise<void> {
    if (this.ended || !this.child) return;
    if (!this.closing) {
      this.closing = true;
      this.child.stdin.end();
    }
    const close = this.processClose ?? Promise.resolve();
    let timer: NodeJS.Timeout | undefined;
    const graceful = await Promise.race([
      close.then(() => true),
      new Promise<false>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(false), this.shutdownGraceMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!graceful && !this.ended) {
      await this.terminateProcessTree(true);
      await Promise.race([
        close,
        new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, this.shutdownGraceMs);
        }),
      ]);
    }
  }

  private async ensureStarted(): Promise<void> {
    if (!this.startPromise) this.startPromise = this.start();
    return this.startPromise;
  }

  private async start(): Promise<void> {
    validateExecutableInputs(this.bundlePath, this.workspace, this.verifyPinnedBundle);
    const child = spawn(process.execPath, [this.bundlePath, "rpc", "--stdio"], {
      cwd: this.workspace,
      env: minimalEnvironment(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.processClose = new Promise<void>((resolvePromise) => {
      child.once("close", () => {
        this.ended = true;
        resolvePromise();
      });
    });
    child.stderr.resume();
    child.stdin.on("error", (error) => {
      this.failTransport(new IgorTransportError("Igor RPC stdin failed.", error));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const frame of this.decoder.push(chunk)) this.acceptFrame(frame);
      } catch (error) {
        this.failTransport(error);
      }
    });
    child.stdout.once("end", () => {
      try {
        this.decoder.finish();
      } catch (error) {
        this.failTransport(error);
        return;
      }
      if (this.pending.size > 0) {
        this.failTransport(new IgorTransportError("Igor RPC transport reached EOF before a terminal response."));
      }
    });
    child.once("error", (error) => {
      this.failTransport(new IgorTransportError("Could not start the pinned Igor RPC bundle.", error));
    });
    child.once("close", (code, signal) => {
      if (this.pending.size > 0) {
        this.failTransport(new IgorTransportError(
          `Igor RPC process terminated before completion (code=${String(code)}, signal=${String(signal)}).`,
        ));
      }
    });

    const initialized = await this.requestInternal("initialize", {
      protocol_major: IGOR_RPC_PROTOCOL_MAJOR,
      schema_digest: IGOR_RPC_SCHEMA_DIGEST,
      capabilities: [...IGOR_RPC_REQUIRED_CAPABILITIES],
    }, this.requestTimeoutMs);
    this.validateInitialize(initialized.result);
  }

  private validateInitialize(value: unknown): void {
    if (!isIgorRecord(value)
      || value.protocol_major !== IGOR_RPC_PROTOCOL_MAJOR
      || value.schema_digest !== IGOR_RPC_SCHEMA_DIGEST
      || !Array.isArray(value.capabilities)
      || !isIgorRecord(value.limits)) {
      throw new IgorProtocolError("Igor RPC initialize result is incompatible.");
    }
    const capabilities = value.capabilities;
    if (capabilities.length !== IGOR_RPC_REQUIRED_CAPABILITIES.length
      || IGOR_RPC_REQUIRED_CAPABILITIES.some((capability) => !capabilities.includes(capability))) {
      throw new IgorProtocolError("Igor RPC initialize capabilities are incompatible.");
    }
    if (value.limits.unfinished_frame_backstop_bytes
        !== IGOR_RPC_UNFINISHED_FRAME_BACKSTOP_BYTES
      || value.limits.unfinished_frame_backstop_negotiated !== false
      || value.limits.session_list_pagination !== "unsupported") {
      throw new IgorProtocolError("Igor RPC initialize limits are incompatible.");
    }
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<RpcRequestResult> {
    await this.ensureStarted();
    return this.requestInternal(method, params, timeoutMs);
  }

  private requestInternal(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<RpcRequestResult> {
    if (!this.child || this.ended) {
      return Promise.reject(new IgorTransportError("Igor RPC process is not running."));
    }
    const id = this.nextRequestId++;
    return new Promise<RpcRequestResult>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        this.ignoredResponseIds.add(id);
        if (method === "run.start" || method === "run.input" || method === "run.resume") {
          void this.cancelAndShutdown(id);
        } else {
          void this.beginTimedOutShutdown();
        }
        reject(new IgorTimeoutError(`Igor RPC ${method} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        expectedSequence: 1,
        output: "",
        timer,
        resolve: resolvePromise,
        reject,
      });
      void this.writeFrame({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        this.failTransport(error);
      });
    });
  }

  private async writeFrame(frame: IgorRpcFrame): Promise<void> {
    if (!this.child || this.ended || this.child.stdin.destroyed) {
      throw new IgorTransportError("Igor RPC stdin is closed.");
    }
    if (!this.child.stdin.write(encodeIgorRpcFrame(frame))) {
      await once(this.child.stdin, "drain");
    }
  }

  private acceptFrame(frame: IgorRpcFrame): void {
    const notification = parseIgorEventNotification(frame);
    if (notification) {
      const pending = this.pending.get(notification.params.request_id);
      if (!pending) {
        if (this.ignoredResponseIds.has(notification.params.request_id)) return;
        throw new IgorProtocolError("Igor event references an unknown request ID.");
      }
      if (notification.params.sequence !== pending.expectedSequence) {
        throw new IgorProtocolError(
          `Igor event sequence is not lossless: expected ${pending.expectedSequence}, received ${notification.params.sequence}.`,
        );
      }
      pending.expectedSequence += 1;
      this.acceptEvent(pending, notification.params.event);
      return;
    }

    if (frame.jsonrpc !== "2.0" || !isIgorJsonRpcId(frame.id)) {
      throw new IgorProtocolError("Igor RPC response is malformed.");
    }
    if (this.ignoredResponseIds.delete(frame.id)) return;
    const pending = this.pending.get(frame.id);
    if (!pending) throw new IgorProtocolError("Igor RPC response references an unknown request ID.");
    const rpcError = Object.hasOwn(frame, "error")
      ? parseRpcErrorResponse(frame)
      : undefined;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (rpcError) {
      pending.reject(rpcError);
      return;
    }
    if (!Object.hasOwn(frame, "result")) {
      pending.reject(new IgorProtocolError("Igor RPC response has neither result nor error."));
      return;
    }
    pending.resolve({
      result: frame.result,
      output: pending.output,
      ...(pending.usage ? { usage: pending.usage } : {}),
    });
  }

  private acceptEvent(pending: PendingRequest, event: IgorRpcEvent): void {
    if (event.kind === "output") pending.output += event.text;
    if (event.kind === "usage") pending.usage = { ...event.usage };
  }

  private async sendCancellation(requestId: IgorJsonRpcId): Promise<void> {
    const id = this.nextRequestId++;
    this.ignoredResponseIds.add(id);
    try {
      await this.writeFrame({
        jsonrpc: "2.0",
        id,
        method: "run.cancel",
        params: { request_id: requestId },
      });
    } catch {
      // The timeout result is already authoritative; cleanup below owns the broken transport.
    }
  }

  private async cancelAndShutdown(requestId: IgorJsonRpcId): Promise<void> {
    // Preserve wire order: the cancel frame must enter stdin before shutdown closes it.
    await this.sendCancellation(requestId);
    await this.beginTimedOutShutdown();
  }

  private async beginTimedOutShutdown(): Promise<void> {
    await Promise.resolve();
    if (this.child && !this.child.stdin.destroyed) this.child.stdin.end();
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(resolvePromise, this.shutdownGraceMs);
      this.processClose?.then(() => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
    if (!this.ended) await this.terminateProcessTree(true);
  }

  private failTransport(cause: unknown): void {
    const error = cause instanceof IgorProtocolError || cause instanceof IgorTransportError
      ? cause
      : new IgorTransportError("Igor RPC transport failed.", cause);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.closing) {
      this.closing = true;
      if (this.child && !this.child.stdin.destroyed) this.child.stdin.end();
      void this.terminateProcessTree(true);
    }
  }

  private async terminateProcessTree(force: boolean): Promise<void> {
    const child = this.child;
    if (!child || this.ended || child.pid === undefined) return;
    if (process.platform === "win32") {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      if (systemRoot) {
        const taskkill = join(systemRoot, "System32", "taskkill.exe");
        if (existsSync(taskkill)) {
          const args = ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])];
          const killer = spawn(taskkill, args, {
            shell: false,
            windowsHide: true,
            stdio: "ignore",
          });
          await once(killer, "close").catch(() => undefined);
          return;
        }
      }
      child.kill();
      return;
    }
    try {
      process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
    } catch {
      child.kill(force ? "SIGKILL" : "SIGTERM");
    }
  }
}

export async function listActiveIgorAccounts(
  options: IgorClientOptions,
): Promise<IgorAccountList> {
  const client = new IgorClient(options);
  try {
    return await client.listAccounts();
  } finally {
    await client.close();
  }
}

export async function listIgorCatalog(
  options: IgorClientOptions,
): Promise<IgorCatalog> {
  const client = new IgorClient(options);
  try {
    return await client.getCatalog();
  } finally {
    await client.close();
  }
}
