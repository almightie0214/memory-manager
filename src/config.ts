import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_LOCAL_EMBED_MODEL, readSettings, resolveDataDir } from "./settings.js";
import type { RetrievalMode } from "./types.js";

export type AppConfig = {
  dataDir: string;
  ollamaHost: string;
  embedModel: string;
  extractModel: string;
  obsidianVault?: string;
  obsidianFolder: string;
  repoMemoryFolder: string;
  graphifyDir: string;
  hookMode: "off" | "raw" | "smart";
  // Q1: minimum cosine a memory must clear to be a search hit (env SELF_IMPROVE_MIN_SCORE).
  minScore: number;
  // Optional to preserve callers constructing AppConfig directly. Dense remains the default.
  retrievalMode?: RetrievalMode;
  retrievalRrfK?: number;
  retrievalMmrLambda?: number;
  retrievalMmrCandidates?: number;
  // A4-T08: separate threshold for the repo-knowledge corpus (env SELF_IMPROVE_KNOWLEDGE_MIN_SCORE).
  // Knowledge docs are raw summaries, memories are (now leaner) templated text — one shared minScore let
  // union serving lean toward knowledge. Defaults above minScore so knowledge must clear a higher bar.
  knowledgeMinScore: number;
  // C4: per-file event-log retention cap; drain rotates the oldest records past this into a
  // .archive.jsonl sibling (env SELF_IMPROVE_EVENT_LOG_CAP).
  eventLogCap: number;
  // R7-E2: TTL (ms) after which drain sweeps orphaned/unprocessed context+echo files so neither
  // directory accumulates (env SELF_IMPROVE_ECHO_TTL_MS, default 7 days).
  echoTtlMs: number;
  // R9: fixed Ollama context window (num_ctx) for extraction/correction generate calls. The prompt is
  // trimmed oldest-first to fit num_ctx − RESPONSE_RESERVE instead of letting Ollama silently drop the
  // oldest prompt tokens (env SELF_IMPROVE_EXTRACT_CTX, default 8192, min 2048). Fixed, not per-prompt:
  // changing num_ctx between calls reloads the Ollama runner, which would thrash on every drain.
  extractCtx: number;
  // R10-D1: the max number of LLM extraction/correction calls one drainPending() performs; the
  // remainder waits for the next drain (env SELF_IMPROVE_DRAIN_BUDGET, default 8, min 1). Advances
  // that cost no LLM (empty windows, coalesced markers, echo-credit processing, non-hint event scans)
  // don't consume budget. Since T4 the absolute deadline (drainDeadlineMs) is the latency wall for
  // MCP-entry drains, so the budget's job is throughput per trigger: R19-T02 sized the default to
  // fill the 90s deadline window at the measured ~10s/extraction (docs/reports/2026-07-11-r19-health.md
  // §2.3) instead of undershooting it at 3; process_pending remains the loop-until-empty valve.
  drainBudget: number;
  // R11-K1: per-hook-call cap (ms) on the knowledge-index embed window. The effective budget is
  // min(this, shared hook deadline − elapsed-since-hook-start); 0 disables knowledge indexing
  // (env SELF_IMPROVE_KNOWLEDGE_EMBED_MS, default 2000).
  knowledgeEmbedMs: number;
  // T3 (P3): hard wall-clock budget (ms) for one hook invocation. stdin read, store-lock wait,
  // raw-event append, recall, and knowledge indexing all share ONE absolute deadline measured from
  // hook start (env SELF_IMPROVE_HOOK_BUDGET_MS, default 3000).
  hookBudgetMs: number;
  // T4 (P4): wall-clock budget (ms) for one MCP-entry drain. The drain budget counts generate calls
  // only, so one extraction (generate + up to 10 candidate embeds) could exceed the MCP client's tool
  // timeout (.mcp.json tool_timeout_sec 120). Entry drains (start_task/finish_task/begin_turn/
  // process_pending) pass Date.now()+this as an absolute deadline; the dist/drain.js CLI passes none
  // and drains in full (env SELF_IMPROVE_DRAIN_DEADLINE_MS, default 90000 — under the 120s timeout
  // with headroom for the tool's own recall/embed work).
  drainDeadlineMs: number;
  // R19-T04: pending-event count above which the status CLI surfaces a BACKLOG warning
  // (env SELF_IMPROVE_EVENT_BACKLOG_WARN, default 2000, min 1). 7,212 events accumulated with no
  // signal before R19 — a growing backlog must be loud, never silent.
  eventBacklogWarn: number;
  // T2: explicit opt-in (env SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true) to a non-loopback Ollama —
  // memory/prompt data leaves this machine, so it is never implied.
  allowRemoteOllama: boolean;
  // T2: set when OLLAMA_HOST is non-loopback or unparseable without the opt-in. Entry points must
  // refuse to start outbound work: MCP/CLI abort with this message, the hook logs it and fails open.
  ollamaHostError?: string;
};

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

const HOOK_MODES: readonly AppConfig["hookMode"][] = ["off", "raw", "smart"];

function hookMode(): AppConfig["hookMode"] {
  const raw = env("SELF_IMPROVE_HOOK_MODE");
  if (raw === undefined) return "smart";
  if ((HOOK_MODES as readonly string[]).includes(raw)) return raw as AppConfig["hookMode"];
  process.stderr.write(`[config] Unknown SELF_IMPROVE_HOOK_MODE "${raw}"; falling back to "smart".\n`);
  return "smart";
}

const LOOPBACK_HOSTNAMES: readonly string[] = ["localhost", "127.0.0.1", "::1", "[::1]"];

// T2 (P2): local-only boundary decision, pure so the fetch layer can re-check it. Returns the
// actionable block reason when `url` is non-loopback OR unparseable and the remote opt-in is off.
// An unparseable host is blocked too — the old parse-swallow let it bypass even the warning.
// Generic over the host label / opt-in env so the OpenAI-compatible provider path shares ONE
// boundary implementation instead of a near-copy that could drift.
export function llmBoundaryError(url: string, allowRemote: boolean, hostLabel: string, optInEnv: string): string | undefined {
  if (allowRemote) return undefined;
  let hostname: string | undefined;
  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = undefined;
  }
  if (hostname !== undefined && LOOPBACK_HOSTNAMES.includes(hostname)) return undefined;
  const reason = hostname === undefined ? "is not a parseable URL" : `has non-loopback hostname "${hostname}"`;
  return `${hostLabel} "${url}" ${reason}; memory/prompt data would leave this machine, so outbound LLM requests are blocked. Use a loopback address (e.g. http://127.0.0.1:11434) or set ${optInEnv}=true to explicitly allow the remote endpoint.`;
}

export function ollamaBoundaryError(host: string, allowRemote: boolean): string | undefined {
  return llmBoundaryError(host, allowRemote, "OLLAMA_HOST", "SELF_IMPROVE_ALLOW_REMOTE_OLLAMA");
}

function resolveOllamaHost(allowRemote: boolean): { host: string; error?: string } {
  const host = (env("OLLAMA_HOST") ?? "http://localhost:11434").replace(/\/+$/, "");
  const blocked = ollamaBoundaryError(host, false);
  if (!blocked) return { host };
  if (allowRemote) {
    process.stderr.write(`[config] OLLAMA_HOST "${host}" is not loopback; SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true — memory data may leave this machine.\n`);
    return { host };
  }
  return { host, error: blocked };
}

// A5-T04: single validated entry point for numeric env vars. When a var is set but its (optionally
// floored) value fails `check`, we warn like hookMode() (name, raw value, resolved value) instead of
// silently substituting the default — the silent path could permanently disable recall (out-of-range
// minScore) or shrink a budget with no visible reason. `clamp`, when given, snaps a finite out-of-range
// value onto the boundary (extractCtx/drainBudget minimums) rather than jumping to the default; a
// non-finite value still falls back. An unset var takes the default with no warning.
function numEnv(
  name: string,
  fallback: number,
  check: (value: number) => boolean,
  opts: { floor?: boolean; clamp?: (value: number) => number } = {}
): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  let value = Number(raw);
  if (opts.floor) value = Math.floor(value);
  if (Number.isFinite(value)) {
    if (check(value)) return value;
    if (opts.clamp) {
      const clamped = opts.clamp(value);
      process.stderr.write(`[config] ${name}="${raw}" out of range; clamped to ${clamped}.\n`);
      return clamped;
    }
  }
  process.stderr.write(`[config] ${name}="${raw}" is invalid; falling back to ${fallback}.\n`);
  return fallback;
}

const isCosine = (value: number): boolean => value >= 0 && value < 1;

function retrievalMode(): RetrievalMode {
  const value = env("SELF_IMPROVE_RETRIEVAL_MODE");
  if (!value) return "dense";
  if (value === "dense" || value === "hybrid-rrf" || value === "hybrid-rrf-mmr") return value;
  process.stderr.write(`[config] SELF_IMPROVE_RETRIEVAL_MODE="${value}" is invalid; falling back to dense.\n`);
  return "dense";
}

export function loadConfig(): AppConfig {
  const dataDir = resolveDataDir();
  // Dashboard-editable overlay (settings.json > env > default) — see settings.ts for scope/precedence.
  const settings = readSettings(dataDir);
  // Match providerFor's precedence without importing ollama.ts (which would create a config cycle).
  const embedProvider = settings.embedProvider ?? env("SELF_IMPROVE_EMBED_PROVIDER");
  const graphifyDir = resolve(env("GRAPHIFY_DIR") ?? join(dataDir, "graphify"));
  const allowRemoteOllama = env("SELF_IMPROVE_ALLOW_REMOTE_OLLAMA") === "true";
  const { host: ollamaHost, error: ollamaHostError } = resolveOllamaHost(allowRemoteOllama);

  return {
    dataDir,
    ollamaHost,
    allowRemoteOllama,
    ollamaHostError,
    // Provider-neutral model names (external-provider setups shouldn't have to write an OpenAI model
    // into an OLLAMA_* var); the OLLAMA_* names stay as fallbacks for existing configs.
    embedModel: settings.embedModel ?? env("SELF_IMPROVE_EMBED_MODEL") ?? env("OLLAMA_EMBED_MODEL") ?? (embedProvider === "local" ? DEFAULT_LOCAL_EMBED_MODEL : "nomic-embed-text"),
    extractModel: settings.extractModel ?? env("SELF_IMPROVE_EXTRACT_MODEL") ?? env("OLLAMA_EXTRACT_MODEL") ?? env("OLLAMA_MODEL") ?? "qwen3:8b",
    obsidianVault: env("SELF_IMPROVE_OBSIDIAN_VAULT"),
    obsidianFolder: env("SELF_IMPROVE_OBSIDIAN_FOLDER") ?? "Self Improvement/Failures",
    repoMemoryFolder: env("SELF_IMPROVE_REPO_MEMORY_FOLDER") ?? ".memory/agent",
    graphifyDir,
    hookMode: hookMode(),
    minScore: numEnv("SELF_IMPROVE_MIN_SCORE", 0.25, isCosine),
    retrievalMode: retrievalMode(),
    retrievalRrfK: numEnv("SELF_IMPROVE_RETRIEVAL_RRF_K", 60, (v) => v > 0),
    retrievalMmrLambda: numEnv("SELF_IMPROVE_RETRIEVAL_MMR_LAMBDA", 0.7, (v) => v >= 0 && v <= 1),
    retrievalMmrCandidates: numEnv("SELF_IMPROVE_RETRIEVAL_MMR_CANDIDATES", 50, (v) => Number.isSafeInteger(v) && v >= 1),
    knowledgeMinScore: numEnv("SELF_IMPROVE_KNOWLEDGE_MIN_SCORE", 0.5, isCosine),
    eventLogCap: numEnv("SELF_IMPROVE_EVENT_LOG_CAP", 5000, (v) => v >= 1, { floor: true }),
    echoTtlMs: numEnv("SELF_IMPROVE_ECHO_TTL_MS", 7 * 24 * 60 * 60 * 1000, (v) => v >= 0, { floor: true }),
    extractCtx: numEnv("SELF_IMPROVE_EXTRACT_CTX", 8192, (v) => v >= 2048, { floor: true, clamp: (v) => Math.max(2048, v) }),
    drainBudget: numEnv("SELF_IMPROVE_DRAIN_BUDGET", 8, (v) => v >= 1, { floor: true, clamp: (v) => Math.max(1, v) }),
    knowledgeEmbedMs: numEnv("SELF_IMPROVE_KNOWLEDGE_EMBED_MS", 2000, (v) => v >= 0, { floor: true }),
    hookBudgetMs: numEnv("SELF_IMPROVE_HOOK_BUDGET_MS", 3000, (v) => v >= 1, { floor: true }),
    drainDeadlineMs: numEnv("SELF_IMPROVE_DRAIN_DEADLINE_MS", 90_000, (v) => v >= 1, { floor: true }),
    eventBacklogWarn: numEnv("SELF_IMPROVE_EVENT_BACKLOG_WARN", 2000, (v) => v >= 1, { floor: true, clamp: (v) => Math.max(1, v) })
  };
}
