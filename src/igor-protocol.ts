export const IGOR_RPC_PROTOCOL_MAJOR = "igor.rpc/1" as const;
export const IGOR_RPC_SCHEMA_DIGEST =
  "d23b8fba87ac87f7dbca6a05cecf7f211251ab9938087445a76d1527f35a47dd" as const;
export const IGOR_RPC_CORPUS_DIGEST =
  "219774f1f63351039b32657e518a22e5c1a17d98913027b5ca6a8ceb068baa0f" as const;
export const IGOR_RPC_UNFINISHED_FRAME_BACKSTOP_BYTES = 8 * 1024 * 1024;

export const IGOR_RPC_REQUIRED_CAPABILITIES = [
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
] as const;

export const IGOR_RPC_ERROR_CODES = [
  "RPC_PARSE_ERROR",
  "RPC_INVALID_REQUEST",
  "RPC_UNKNOWN_METHOD",
  "RPC_INVALID_PARAMS",
  "RPC_INTERNAL",
  "RPC_NOT_INITIALIZED",
  "RPC_ALREADY_INITIALIZED",
  "RPC_INCOMPATIBLE_PROTOCOL",
  "RPC_INCOMPATIBLE_SCHEMA",
  "RPC_MISSING_CAPABILITY",
  "RPC_DUPLICATE_REQUEST_ID",
  "RPC_UNKNOWN_ENUM",
  "RPC_SESSION_TOPOLOGY",
  "RPC_INTERACTION_CONSUMED",
  "RPC_CANCELLED",
  "RPC_TRANSPORT_TERMINATED",
  "RPC_MALFORMED_FRAME",
  "RPC_BATCH_UNSUPPORTED",
  "RPC_UNFINISHED_FRAME",
  "RPC_UNFINISHED_FRAME_BACKSTOP",
  "RPC_ACCOUNT_NOT_FOUND",
  "RPC_ACCOUNT_LABEL_CONFLICT",
  "RPC_LOGIN_UNAVAILABLE",
  "RPC_LOGIN_FAILED",
  "RPC_PRINCIPAL_VERIFICATION_FAILED",
  "RPC_STALE_ACCOUNT_GENERATION",
  "RPC_ACCOUNT_IN_USE_CONFIRMATION_REQUIRED",
  "RPC_SESSION_NOT_FOUND",
  "RPC_RUN_ADMISSION_DENIED",
  "RPC_RUN_VALIDATION",
  "RPC_USAGE_UNAVAILABLE",
] as const;

export type IgorRpcErrorCode = (typeof IGOR_RPC_ERROR_CODES)[number];

const IGOR_RPC_ERROR_CODE_SET = new Set<string>(IGOR_RPC_ERROR_CODES);

export function isIgorRpcErrorCode(value: unknown): value is IgorRpcErrorCode {
  return typeof value === "string" && IGOR_RPC_ERROR_CODE_SET.has(value);
}

export type IgorJsonRpcId = string | number;
export type IgorRpcFrame = Record<string, unknown>;
export type IgorRpcViewState =
  | "loading"
  | "refreshing"
  | "empty"
  | "ready"
  | "stale"
  | "partial"
  | "unavailable";

export type IgorRpcAccount = {
  account_id: string;
  provider: string;
  label: string;
  principal: string;
};

export type IgorRpcEvent =
  | { kind: "progress"; message: string }
  | { kind: "output"; text: string }
  | { kind: "usage"; usage: Record<string, unknown> }
  | { kind: "route_receipt"; route: Record<string, unknown> }
  | { kind: "semantic"; event: Record<string, unknown> }
  | {
      kind: "interaction";
      interaction_id: string;
      interaction: Record<string, unknown>;
    };

export type IgorRpcEventNotification = {
  jsonrpc: "2.0";
  method: "igor.event";
  params: {
    request_id: IgorJsonRpcId;
    sequence: number;
    event: IgorRpcEvent;
  };
};

export class IgorProtocolError extends Error {
  constructor(
    message: string,
    public readonly code = "RPC_INVALID_REQUEST",
    public override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "IgorProtocolError";
  }
}

export function isIgorRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isIgorJsonRpcId(value: unknown): value is IgorJsonRpcId {
  return (typeof value === "string" && value.length > 0)
    || (typeof value === "number" && Number.isSafeInteger(value));
}

function decodeFrame(bytes: Uint8Array): IgorRpcFrame {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new IgorProtocolError("Igor RPC frame is not valid UTF-8.", "RPC_MALFORMED_FRAME", error);
  }
  if (text.endsWith("\r")) text = text.slice(0, -1);
  if (!text) throw new IgorProtocolError("Igor RPC frame is empty.", "RPC_MALFORMED_FRAME");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new IgorProtocolError("Igor RPC frame is not valid JSON.", "RPC_MALFORMED_FRAME", error);
  }
  if (Array.isArray(parsed)) {
    throw new IgorProtocolError(
      "Igor RPC batch frames are unsupported.",
      "RPC_BATCH_UNSUPPORTED",
    );
  }
  if (!isIgorRecord(parsed)) {
    throw new IgorProtocolError("Igor RPC frame must contain an object.");
  }
  return parsed;
}

export class IgorRpcFrameDecoder {
  private unfinished = Buffer.alloc(0);

  constructor(
    private readonly unfinishedFrameBackstopBytes =
      IGOR_RPC_UNFINISHED_FRAME_BACKSTOP_BYTES,
  ) {
    if (!Number.isSafeInteger(unfinishedFrameBackstopBytes)
      || unfinishedFrameBackstopBytes < 1) {
      throw new IgorProtocolError("Igor RPC unfinished-frame backstop must be positive.");
    }
  }

  push(chunk: string | Uint8Array): IgorRpcFrame[] {
    const incoming = typeof chunk === "string"
      ? Buffer.from(chunk, "utf8")
      : Buffer.from(chunk);
    const bytes = this.unfinished.length === 0
      ? incoming
      : Buffer.concat([this.unfinished, incoming]);
    const frames: IgorRpcFrame[] = [];
    let start = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      if (bytes[index] !== 0x0a) continue;
      frames.push(decodeFrame(bytes.subarray(start, index)));
      start = index + 1;
    }
    this.unfinished = Buffer.from(bytes.subarray(start));
    if (this.unfinished.length > this.unfinishedFrameBackstopBytes) {
      this.unfinished = Buffer.alloc(0);
      throw new IgorProtocolError(
        "Igor RPC unfinished frame exceeded the bootstrap memory backstop.",
        "RPC_UNFINISHED_FRAME_BACKSTOP",
      );
    }
    return frames;
  }

  finish(): void {
    if (this.unfinished.length === 0) return;
    const bytes = this.unfinished.length;
    this.unfinished = Buffer.alloc(0);
    throw new IgorProtocolError(
      `Igor RPC transport ended with an unfinished frame (${bytes} bytes).`,
      "RPC_UNFINISHED_FRAME",
    );
  }
}

export function encodeIgorRpcFrame(message: IgorRpcFrame): string {
  return `${JSON.stringify(message)}\n`;
}

export function parseIgorEventNotification(
  frame: IgorRpcFrame,
): IgorRpcEventNotification | undefined {
  if (frame.method !== "igor.event") return undefined;
  if (frame.jsonrpc !== "2.0" || !isIgorRecord(frame.params)) {
    throw new IgorProtocolError("Igor event notification is malformed.");
  }
  const params = frame.params;
  if (!isIgorJsonRpcId(params.request_id)
    || !Number.isSafeInteger(params.sequence)
    || (params.sequence as number) < 1
    || !isIgorRecord(params.event)
    || typeof params.event.kind !== "string") {
    throw new IgorProtocolError("Igor event notification correlation is malformed.");
  }
  const event = params.event;
  switch (event.kind) {
    case "progress":
      if (typeof event.message !== "string") break;
      return frame as unknown as IgorRpcEventNotification;
    case "output":
      if (typeof event.text !== "string") break;
      return frame as unknown as IgorRpcEventNotification;
    case "usage":
      if (!isIgorRecord(event.usage)) break;
      return frame as unknown as IgorRpcEventNotification;
    case "route_receipt":
      if (!isIgorRecord(event.route)) break;
      return frame as unknown as IgorRpcEventNotification;
    case "semantic":
      if (!isIgorRecord(event.event)) break;
      return frame as unknown as IgorRpcEventNotification;
    case "interaction":
      if (typeof event.interaction_id !== "string"
        || !isIgorRecord(event.interaction)) break;
      return frame as unknown as IgorRpcEventNotification;
    default:
      break;
  }
  throw new IgorProtocolError(`Igor event "${String(event.kind)}" is malformed.`);
}
