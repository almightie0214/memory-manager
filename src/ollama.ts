import { appendFile } from "node:fs";
import { join } from "node:path";
import { llmBoundaryError, ollamaBoundaryError } from "./config.js";
import {
  IgorAccountSelectionError,
  IgorClient,
  IgorRpcError,
  IgorTimeoutError,
  IgorTransportError,
} from "./igor-client.js";
import { IgorProtocolError } from "./igor-protocol.js";
import { withLocalTransformersEnvironment } from "./local-transformers.js";
import { readSettings, resolveDataDir } from "./settings.js";

export class OllamaError extends Error {
  // retryable = the daemon was unreachable (down / not started yet). Callers may leave queued work
  // for a later attempt. Non-retryable errors (bad status, missing model, unparseable output) will
  // not fix themselves on retry and should be treated as terminal for that item.
  constructor(message: string, public override readonly cause?: unknown, public readonly retryable = false, public readonly status?: number) {
    super(message);
    this.name = "OllamaError";
  }
}

// Old Ollama (pre-/api/embed) 404s the endpoint itself; a modern daemon 404s a missing model. Both
// let embedText fall through to the legacy /api/embeddings endpoint before giving up.
function isEndpointMissing(error: unknown): boolean {
  return error instanceof OllamaError && (error.status === 404 || error.status === 405);
}

// S5: bound every Ollama call with a timeout so a stalled server surfaces as OllamaError
// instead of hanging forever. Env overrides let slow local hardware raise the ceiling.
function timeoutMs(envName: string, fallback: number): number {
  const raw = Number(process.env[envName]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

// ── external provider (OpenAI-compatible) ────────────────────────────────────────────────────────
// Per-role provider switch: settings.json (dashboard-editable) > SELF_IMPROVE_EMBED_PROVIDER /
// SELF_IMPROVE_EXTRACT_PROVIDER env > "ollama". "openai" routes that role to an OpenAI-compatible
// endpoint (OpenAI, OpenRouter, Groq, LM Studio, …) at the configured base URL with
// SELF_IMPROVE_OPENAI_API_KEY (env-only — never the settings file). Settings/env are read per call
// (like the timeouts above) so a dashboard save applies to long-lived processes without a reload.
// Anything but "openai" — including a typo — stays on local Ollama: the fail-safe direction for the
// T2 data boundary is "data does not leave", so we warn once instead of guessing.
export type LlmRole = "embed" | "extract";
export type LlmProvider = "ollama" | "openai" | "igor" | "local";
const warnedProviders = new Set<string>();

// The data dir this module reads settings from and writes usage rows to. MemoryStore announces its
// config.dataDir on construction so an explicit-config store (verify.mjs, tests) stays fully
// isolated from the env-derived default — without this, a mock-LLM test would read the REAL user's
// settings.json for provider routing and append usage rows into the real store. Falls back to the
// env-derived dir for storeless callers (hook recall path). Last-constructed store wins, which
// matches the one-store-per-process production shape and the sequential-store test shape.
let activeDataDir: string | undefined;

export function setLlmDataDir(dir: string): void {
  activeDataDir = dir;
}

function llmDataDir(): string {
  return activeDataDir ?? resolveDataDir();
}

function llmSettings(): ReturnType<typeof readSettings> {
  return readSettings(llmDataDir());
}

export function providerFor(role: LlmRole): LlmProvider {
  const fromSettings = role === "embed" ? llmSettings().embedProvider : llmSettings().extractProvider;
  if (fromSettings) return fromSettings;
  const envName = role === "embed" ? "SELF_IMPROVE_EMBED_PROVIDER" : "SELF_IMPROVE_EXTRACT_PROVIDER";
  const raw = process.env[envName]?.trim();
  if (!raw || raw === "ollama") return "ollama";
  if (raw === "openai") return "openai";
  if (raw === "local" && role === "embed") return "local";
  // igor is extract-only: subscriptions expose no embeddings API, so an embed=igor env is a config
  // mistake that falls back local (fail-safe direction), same as any other unknown value.
  if (raw === "igor" && role === "extract") return "igor";
  if (!warnedProviders.has(envName)) {
    warnedProviders.add(envName);
    process.stderr.write(`[config] Unknown ${envName} "${raw}"; falling back to "ollama".\n`);
  }
  return "ollama";
}

// Local, best-effort token accounting: one JSONL row per successful LLM call (llm-usage.jsonl in
// the data dir). Answers "how many tokens has MM spent, and how much went to which provider" —
// the dashboard aggregates it. Fire-and-forget append: accounting is observability, it must never
// fail or slow the call it measures. Token fields are omitted when the provider reports none
// (legacy Ollama embeddings); the call itself is still counted.
// ponytail: unbounded append (~1 short line per LLM call, MB-scale per year); reuse the
// eventLogCap rotation pattern if it ever matters.
function recordUsage(role: LlmRole, provider: LlmProvider, model: string, promptTokens?: unknown, completionTokens?: unknown): void {
  try {
    const row: Record<string, unknown> = { at: new Date().toISOString(), role, provider, model };
    if (typeof promptTokens === "number" && Number.isFinite(promptTokens)) row.promptTokens = promptTokens;
    if (typeof completionTokens === "number" && Number.isFinite(completionTokens)) row.completionTokens = completionTokens;
    appendFile(join(llmDataDir(), "llm-usage.jsonl"), JSON.stringify(row) + "\n", () => {});
  } catch {
    // Accounting must never break the LLM call it observes.
  }
}

// T2: opt-in for LLM traffic to a non-loopback endpoint. The settings checkbox and the env var are
// both explicit user decisions; either grants it.
export function allowRemoteLlm(): boolean {
  return llmSettings().allowRemoteLlm === true || process.env.SELF_IMPROVE_ALLOW_REMOTE_LLM?.trim() === "true";
}

function openaiPostOpts(): PostOpts {
  const key = process.env.SELF_IMPROVE_OPENAI_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
  return {
    label: "OpenAI-compatible LLM",
    headers: key ? { authorization: `Bearer ${key}` } : {},
    // T2: same local-only invariant as Ollama, with its own opt-in — configuring a cloud base URL
    // must still be an explicit "data may leave this machine" decision.
    boundary: (url) => llmBoundaryError(url, allowRemoteLlm(), "SELF_IMPROVE_OPENAI_BASE_URL", "SELF_IMPROVE_ALLOW_REMOTE_LLM"),
    // 429/5xx are transient service states, not poison — queued windows must survive them.
    retryable: (status) => status === 429 || status >= 500
  };
}

export function openaiBase(): string {
  return (llmSettings().openaiBaseUrl || process.env.SELF_IMPROVE_OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
}

type LocalEmbeddingOutput = { data: ArrayLike<number> };
type LocalEmbeddingPipeline = (text: string, options: { pooling: "mean"; normalize: true }) => Promise<LocalEmbeddingOutput>;
type LocalEmbeddingFactory = (model: string, cacheDir: string) => Promise<LocalEmbeddingPipeline>;
const localPipelines = new Map<string, Promise<LocalEmbeddingPipeline>>();
let localEmbeddingFactoryForTest: LocalEmbeddingFactory | undefined;

// Test-only seam: production keeps transformers out of the module graph until local embedding is used.
export function setLocalEmbeddingFactoryForTest(factory?: LocalEmbeddingFactory): void {
  localEmbeddingFactoryForTest = factory;
  localPipelines.clear();
}

async function createLocalEmbeddingPipeline(model: string, cacheDir: string): Promise<LocalEmbeddingPipeline> {
  if (localEmbeddingFactoryForTest) return localEmbeddingFactoryForTest(model, cacheDir);
  // transformers.js stores its network policy globally, so serialize this cold initialization with
  // setup and restore its prior environment before returning the constructed pipeline.
  return withLocalTransformersEnvironment(cacheDir, false, async () => {
    const transformers = await import("@huggingface/transformers");
    // transformers' overload union is too large for this project's strict TS compiler to reduce.
    // The narrowed boundary is exactly the feature-extraction pipeline contract consumed below.
    const pipelineFactory = transformers.pipeline as unknown as (task: string, model: string, options: Record<string, string>) => Promise<LocalEmbeddingPipeline>;
    return pipelineFactory("feature-extraction", model, { dtype: "q8" });
  });
}

function localCacheMiss(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /allowRemoteModels=false[\s\S]*file was not found locally|local_files_only=true[\s\S]*file was not found locally/i.test(message);
}

async function localWithinDeadline<T>(operation: Promise<T>, timeout: number): Promise<T> {
  if (!Number.isFinite(timeout)) return operation;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const cause = new Error(`local embedding did not finish within ${timeout}ms`);
          cause.name = "TimeoutError";
          reject(new OllamaError(`Local embedding timed out after ${timeout}ms.`, cause));
        }, timeout);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function embedLocalText(model: string, text: string, timeout: number): Promise<number[]> {
  // One deadline covers both cold pipeline construction and ONNX inference. Individual ONNX work
  // cannot be cancelled, but a caller never waits past this wall-clock budget.
  const deadline = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  const cacheDir = join(llmDataDir(), "models");
  const key = `${cacheDir}\u0000${model}`;
  let pipeline = localPipelines.get(key);
  if (!pipeline) {
    pipeline = createLocalEmbeddingPipeline(model, cacheDir);
    localPipelines.set(key, pipeline);
  }

  let readyPipeline: LocalEmbeddingPipeline;
  try {
    // ONNX execution cannot be cancelled, but callers must regain control at their shared deadline.
    readyPipeline = await localWithinDeadline(pipeline, remaining());
  } catch (error) {
    localPipelines.delete(key);
    if (error instanceof OllamaError) throw error;
    const detail = error instanceof Error ? ` (${error.message})` : "";
    if (localCacheMiss(error)) {
      throw new OllamaError(
        `Local embedding model "${model}" is not cached in "${cacheDir}". Runtime embedding never downloads models; run enable_local_embedding with consent: true (or the local-embedding setup command) to download it.${detail}`,
        error,
        true
      );
    }
    throw new OllamaError(`Local embedding pipeline could not initialize for model "${model}".${detail}`, error);
  }

  try {
    const output = await localWithinDeadline(readyPipeline(text, { pooling: "mean", normalize: true }), remaining());
    return Array.from(output.data);
  } catch (error) {
    if (error instanceof OllamaError) throw error;
    const detail = error instanceof Error ? ` (${error.message})` : "";
    throw new OllamaError(`Local embedding inference failed for model "${model}".${detail}`, error);
  }
}

// ── igor provider (managed account through the pinned stdio RPC bundle) ──────────────────────────
async function runIgor(model: string, prompt: string, timeout: number, workspace: string | undefined): Promise<unknown> {
  if (!allowRemoteLlm()) {
    throw new OllamaError(
      `extract provider "igor" sends extraction prompts to your subscribed cloud providers; memory/prompt data would leave this machine. Set allowRemoteLlm in settings (or SELF_IMPROVE_ALLOW_REMOTE_LLM=true) to explicitly allow it.`,
      undefined, true
    );
  }
  const accountId = llmSettings().igorAccountId;
  if (!accountId) {
    throw new OllamaError(
      "Select an active Igor account in Memory Manager settings before extraction.",
      undefined,
      true,
    );
  }
  if (typeof workspace !== "string" || !workspace.trim()) {
    throw new OllamaError(
      "Igor extraction requires an explicit checkpoint/event workspace; process.cwd() is never used as a fallback.",
      undefined,
      true,
    );
  }

  const client = new IgorClient({ requestTimeoutMs: timeout, workspace });
  try {
    const result = await client.runExtraction({
      accountId,
      model,
      prompt,
      timeoutMs: timeout,
    });
    if (result.output && (result.outcome === "completed" || result.outcome === "max_steps")) {
      try {
        const parsed = parseModelJson(result.output, model);
        const promptTokens = result.usage?.promptTokens
          ?? result.usage?.context_tokens
          ?? result.usage?.input_tokens;
        const completionTokens = result.usage?.completionTokens
          ?? result.usage?.output_tokens;
        recordUsage("extract", "igor", model, promptTokens, completionTokens);
        return parsed;
      } catch (error) {
        if (result.outcome === "completed") throw error;
      }
    }
    throw new OllamaError(
      `igor extraction ended with outcome "${result.outcome}" without valid JSON.`,
      undefined,
      result.outcome === "cancelled",
    );
  } catch (error) {
    if (error instanceof OllamaError) throw error;
    if (error instanceof IgorTimeoutError) {
      throw new OllamaError(`igor request timed out after ${timeout}ms.`, error, true);
    }
    if (error instanceof IgorAccountSelectionError) {
      throw new OllamaError(error.message, error, true);
    }
    if (error instanceof IgorTransportError) {
      throw new OllamaError(`igor RPC transport terminated: ${error.message}`, error, true);
    }
    if (error instanceof IgorRpcError) {
      throw new OllamaError(`igor extraction failed: ${error.message}`, error, error.retryable);
    }
    if (error instanceof IgorProtocolError) {
      throw new OllamaError(`igor returned an invalid RPC stream: ${error.message}`, error);
    }
    throw new OllamaError("igor extraction failed unexpectedly.", error);
  } finally {
    await client.close();
  }
}

// response_format json_object keeps compat models honest, but some still wrap the JSON in a
// markdown fence — strip one before giving up.
function parseModelJson(text: string, model: string): unknown {
  const unfenced = text.replace(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/, "$1");
  try {
    return JSON.parse(unfenced);
  } catch (error) {
    throw new OllamaError(`LLM returned invalid JSON for model "${model}".`, error);
  }
}

// `timeoutMsOverride` (R11-K1) lets a budgeted caller abort the request at its own remaining window —
// an aborted fetch tears its socket down, so no in-flight request can outlive the caller's budget.
// T4: the override can only SHORTEN the env/default ceiling, never extend it — a drain whose absolute
// deadline is still far away must not weaken the per-request bound a slow model is held to.
export async function embedText(host: string, model: string, text: string, timeoutMsOverride?: number): Promise<number[]> {
  const timeout = Math.min(timeoutMs("OLLAMA_EMBED_TIMEOUT_MS", 15_000), timeoutMsOverride ?? Infinity);
  // ponytail: in openai/local mode the `host` arg (config.ollamaHost) is unused — provider routing
  // owns the endpoint or in-process pipeline, and threading it through every call site would touch
  // 7 signatures for no behavior.
  const provider = providerFor("embed");
  if (provider === "local") {
    const embedding = await embedLocalText(model, text, timeout);
    recordUsage("embed", "local", model);
    return embedding;
  }
  if (provider === "openai") {
    const response = await postJson(`${openaiBase()}/embeddings`, { model, input: text }, timeout, openaiPostOpts());
    if (Array.isArray(response?.data?.[0]?.embedding)) {
      recordUsage("embed", "openai", model, response?.usage?.prompt_tokens);
      return response.data[0].embedding;
    }
    throw new OllamaError(`OpenAI-compatible endpoint returned no embedding for model "${model}".`);
  }
  let embedResponse: any;
  try {
    embedResponse = await postJson(`${host}/api/embed`, { model, input: text }, timeout);
  } catch (error) {
    // A real old Ollama 404/405s /api/embed itself — fall through to the legacy endpoint instead of
    // surfacing the 404 (now retryable) and starving the fallback this function exists to reach.
    if (!isEndpointMissing(error)) throw error;
  }
  if (Array.isArray(embedResponse?.embeddings?.[0])) {
    recordUsage("embed", "ollama", model, embedResponse.prompt_eval_count);
    return embedResponse.embeddings[0];
  }

  const legacyResponse = await postJson(`${host}/api/embeddings`, { model, prompt: text }, timeout);
  if (Array.isArray(legacyResponse.embedding)) {
    recordUsage("embed", "ollama", model, legacyResponse.prompt_eval_count);
    return legacyResponse.embedding;
  }

  throw new OllamaError(`Ollama returned no embedding for model "${model}".`);
}

// R9: explicit Ollama runtime options. num_ctx pins the context window so the runner does not load
// with the model's small default and silently drop the oldest prompt tokens; num_predict bounds the
// JSON response reserve. Callers that pass nothing keep today's default-context behavior.
export type GenerateOptions = { num_ctx?: number; num_predict?: number; workspace?: string };

// R12: a thinking model spends its num_predict reserve on the (discarded) reasoning trace, so the
// JSON `response` comes back empty and JSON.parse fails — the observed root cause of invalid-JSON
// extraction failures (2026-07-04 repro). Sending `think: false` suppresses that. A model that does
// not support thinking rejects the field with a 400 ("... does not support thinking"); we fall back
// once WITHOUT think and remember the (host, model) so later calls skip the field. This is
// fallback-not-probing (no capability round-trip) with no env knob — the reserve invariant is
// untouched, the caller sees only the parsed JSON or the unchanged error.
const thinkUnsupported = new Set<string>();

function isThinkUnsupportedError(error: unknown): boolean {
  return error instanceof OllamaError && /does not support thinking/i.test(error.message);
}

// T4: `timeoutMsOverride` has embedText's clamp semantics — a budgeted drain aborts the generate at
// its remaining deadline window, but never past the env/default ceiling.
export async function generateJson(host: string, model: string, prompt: string, options?: GenerateOptions, timeoutMsOverride?: number): Promise<unknown> {
  const timeout = Math.min(timeoutMs("OLLAMA_GENERATE_TIMEOUT_MS", 60_000), timeoutMsOverride ?? Infinity);
  const provider = providerFor("extract");
  if (provider === "igor") return runIgor(model, prompt, timeout, options?.workspace);
  if (provider === "openai") {
    // num_ctx is an Ollama runner knob (server-managed on hosted APIs); num_predict maps to
    // max_tokens — the same "reserve for the JSON response" meaning.
    const chatBody: Record<string, unknown> = {
      model,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      response_format: { type: "json_object" },
      ...(options?.num_predict !== undefined ? { max_tokens: options.num_predict } : {})
    };
    const chatResponse = await postJson(`${openaiBase()}/chat/completions`, chatBody, timeout, openaiPostOpts());
    const content = chatResponse?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new OllamaError(`OpenAI-compatible endpoint returned no message content for model "${model}".`);
    }
    recordUsage("extract", "openai", model, chatResponse?.usage?.prompt_tokens, chatResponse?.usage?.completion_tokens);
    return parseModelJson(content, model);
  }
  const body: Record<string, unknown> = { model, prompt, stream: false, format: "json" };
  const runtimeOptions: Record<string, number> = {};
  if (options?.num_ctx !== undefined) runtimeOptions.num_ctx = options.num_ctx;
  if (options?.num_predict !== undefined) runtimeOptions.num_predict = options.num_predict;
  if (Object.keys(runtimeOptions).length > 0) body.options = runtimeOptions;

  const skipKey = `${host} ${model}`;
  const withThink = !thinkUnsupported.has(skipKey);
  let response: any;
  try {
    response = await postJson(`${host}/api/generate`, withThink ? { ...body, think: false } : body, timeout);
  } catch (error) {
    if (!withThink || !isThinkUnsupportedError(error)) throw error;
    // The model rejects `think`: retry once without it and cache the skip for this process.
    thinkUnsupported.add(skipKey);
    response = await postJson(`${host}/api/generate`, body, timeout);
  }

  // A well-formed /api/generate envelope carries the model output in a string `response`. Anything
  // else (missing/non-string field) is a protocol anomaly, not JSON — stringifying the whole
  // envelope and parsing it would silently succeed with zero candidates. Surface it as a poison
  // (non-retryable) OllamaError so the drain logs and advances instead of losing the window quietly.
  if (typeof response.response !== "string") {
    throw new OllamaError(`Ollama returned no "response" field for model "${model}".`);
  }
  recordUsage("extract", "ollama", model, response.prompt_eval_count, response.eval_count);
  const text = response.response;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new OllamaError(`Ollama returned invalid JSON for model "${model}".`, error);
  }
}

// Per-provider knobs for the shared POST path. Defaults are the Ollama behaviors; the OpenAI path
// swaps the boundary opt-in, error label, retryability rule, and adds the Bearer header.
type PostOpts = {
  label?: string;
  headers?: Record<string, string>;
  boundary?: (url: string) => string | undefined;
  retryable?: (status: number, text: string) => boolean;
};

async function postJson(url: string, body: unknown, timeout: number, opts: PostOpts = {}): Promise<any> {
  const label = opts.label ?? "Ollama";
  // T2: last-line local-only boundary — no code path may open an outbound socket to a non-loopback
  // host without the explicit opt-in, even if an entry point forgot its startup check. Env is read
  // here (not config) because callers pass a bare host string; retryable so a drain hitting a config
  // mistake leaves its windows queued instead of poison-advancing them.
  const boundary = opts.boundary
    ? opts.boundary(url)
    : ollamaBoundaryError(url, process.env.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA?.trim() === "true");
  if (boundary) throw new OllamaError(boundary, undefined, true);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...opts.headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout)
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new OllamaError(`${label} request to ${url} timed out after ${timeout}ms.`, error);
    }
    throw new OllamaError(`Could not reach ${label} at ${url}. Is the server running?`, error, true);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    // A 404 (missing model / unsupported endpoint, "try pulling") is a recoverable environment state
    // like the daemon being down — not a poison marker. Classifying it retryable keeps fresh-install
    // windows queued for a later drain instead of poison-advancing them into permanent loss.
    const retryable = opts.retryable
      ? opts.retryable(response.status, text)
      : response.status === 404 || /not found[\s\S]*pull/i.test(text);
    throw new OllamaError(`${label} request failed (${response.status}): ${text || response.statusText}`, undefined, retryable, response.status);
  }

  // The fetch signal also aborts a stalled body read, so bound it here too and keep the
  // timeout surfacing as OllamaError (S5) instead of a raw abort/parse error.
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new OllamaError(`${label} request to ${url} timed out after ${timeout}ms.`, error);
    }
    throw new OllamaError(`${label} returned an unreadable response body from ${url}.`, error);
  }
}
