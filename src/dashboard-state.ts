import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { llmBoundaryError, type AppConfig } from "./config.js";
import {
  listActiveIgorAccounts,
  listIgorCatalog,
  type IgorAccountList,
} from "./igor-client.js";
import { collectPipelineSnapshot, type PipelineSnapshot } from "./pipeline.js";
import { collectBoundedOllama, collectGpu, formatLogLine, type GpuInfo, type OllamaInfo } from "./status.js";
import { allowRemoteLlm, openaiBase, providerFor } from "./ollama.js";
import { readSettings } from "./settings.js";

export type CandidateRow = {
  id: string; kind: string; state: string; title: string; summary: string; lesson: string;
  // Review materials: what future behavior this buys (extractor's own claim), the gate signals it
  // scored, and an excerpt of the evidence window it was derived from.
  action: string; futureUse: string; stability: string; confidence: string; specificity: string; ephemeral: boolean; evidenceText: string; evidenceLength: number;
  project: string; harness: string; extractedAt: string; memoryId?: string;
};
export type UsageBucket = { role: string; provider: string; calls: number; promptTokens: number; completionTokens: number };
export type DrainState = { running: boolean; startedAt?: string; finishedAt?: string; lastExit?: number; lastReport?: string };
export type ReviewVerdict = { id: string; verdict: "promote" | "reject" | "keep"; reason: string };
export type ReviewState = { running: boolean; startedAt?: string; finishedAt?: string; model?: string; error?: string; verdicts?: ReviewVerdict[]; stopped?: boolean; stopping?: boolean };

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return ""; // missing/unreadable store file → treated as empty (degrade-graceful).
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

// Open candidates (candidate/validated) from candidates.jsonl — the review queue. Joined against
// memories.jsonl state: a candidate whose linked memory was already promoted/retired is resolved,
// not open, and must leave the queue (the candidate row itself keeps its last state). `rows` is the
// newest-`limit` page for the table; `openIds` is the FULL open set (2,373 rows hid behind a
// 30-row page in dogfooding — totals and review coverage must never be page-scoped).
export async function collectCandidates(dataDir: string, limit = 30): Promise<{ rows: CandidateRow[]; openIds: string[] }> {
  const memoryMeta = new Map<string, { state: string; lesson: string; action: string }>();
  for (const raw of (await readText(join(dataDir, "memories.jsonl"))).split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const rec = JSON.parse(raw) as Record<string, unknown>;
      if (str(rec.id)) memoryMeta.set(str(rec.id), { state: str(rec.state), lesson: str(rec.lesson), action: str(rec.action) });
    } catch {
      // Skip a corrupt line.
    }
  }
  const rows: CandidateRow[] = [];
  for (const raw of (await readText(join(dataDir, "candidates.jsonl"))).split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const rec = JSON.parse(raw) as Record<string, unknown>;
      const state = str(rec.state);
      if (state !== "candidate" && state !== "validated") continue;
      const memoryId = str(rec.memoryId) || undefined;
      const meta = memoryId ? memoryMeta.get(memoryId) : undefined;
      if (meta && (meta.state === "promoted" || meta.state === "deprecated" || meta.state === "superseded")) continue;
      const evidence = rec.evidence as Record<string, unknown> | undefined;
      rows.push({
        id: str(rec.id), kind: str(rec.kind), state,
        title: str(rec.title) || str(rec.summary),
        // Detail view payload — the reviewer must be able to read what they are promoting.
        // lesson/action live on the created memory (candidates don't carry them themselves).
        summary: str(rec.summary),
        lesson: meta?.lesson ?? str(rec.lesson),
        action: meta?.action ?? "",
        futureUse: str(rec.futureUse),
        stability: str(rec.stability), confidence: str(rec.confidence), specificity: str(rec.specificity),
        ephemeral: rec.ephemeral === true,
        evidenceText: str(evidence?.text).slice(0, 600),
        // Full length so the UI can distinguish "thin evidence" (a review signal in itself — the
        // extractor had almost nothing to go on) from "long evidence, head-truncated".
        evidenceLength: str(evidence?.text).length,
        project: str(rec.project), harness: str(rec.harness), extractedAt: str(rec.extractedAt),
        ...(memoryId ? { memoryId } : {})
      });
    } catch {
      // Skip a corrupt line — the store quarantines it elsewhere.
    }
  }
  return { rows: rows.slice(-limit).reverse(), openIds: rows.map((r) => r.id) };
}

// Merged tail of the followed log files, same sources and tags as the status CLI.
const LOG_SOURCES = [
  { file: "hook-events.jsonl", tag: "event" },
  { file: "hook-errors.jsonl", tag: "hook-err" },
  { file: "candidate-errors.jsonl", tag: "cand-err" }
] as const;

async function collectLogs(dataDir: string, limit = 40): Promise<string[]> {
  const tail: { ts: string; text: string }[] = [];
  for (const { file, tag } of LOG_SOURCES) {
    for (const raw of (await readText(join(dataDir, file))).split(/\r?\n/).filter((l) => l.trim()).slice(-limit)) {
      let ts = "";
      try {
        const rec = JSON.parse(raw) as Record<string, unknown>;
        ts = str(rec.receivedAt) || str(rec.occurredAt);
      } catch {
        // keep ts empty — the line still renders via formatLogLine's malformed fallback.
      }
      tail.push({ ts, text: formatLogLine(raw, tag, false) });
    }
  }
  tail.sort((a, b) => a.ts.localeCompare(b.ts));
  // Collapse consecutive duplicates (timestamp aside) into one line with a ×N counter — 30 identical
  // "echo-orphan" rows read as noise, "echo-orphan ×30" reads as one fact.
  const collapsed: string[] = [];
  let lastKey = "";
  let count = 0;
  const flush = () => {
    if (count > 1) collapsed[collapsed.length - 1] += `  ×${count}`;
    count = 0;
  };
  for (const { text } of tail.slice(-limit * 2)) {
    const key = text.replace(/^\S+\s/, "");
    if (key === lastKey) {
      count += 1;
      continue;
    }
    flush();
    collapsed.push(text);
    lastKey = key;
    count = 1;
  }
  flush();
  return collapsed.slice(-limit);
}

// Effective view, re-read per request so a settings save reflects immediately in the UI. Models
// overlay the live settings onto the startup config (clearing a model shows the startup value until
// the next process start — the settings panel note covers this).
export function effectiveSettings(config: AppConfig): { extractProvider: string; extractModel: string; embedProvider: string; embedModel: string; reviewModel: string; openaiBaseUrl: string; igorAccountId: string; allowRemoteLlm: boolean } {
  const settings = readSettings(config.dataDir);
  const extractModel = settings.extractModel ?? config.extractModel;
  return {
    extractProvider: providerFor("extract"),
    extractModel,
    embedProvider: providerFor("embed"),
    embedModel: settings.embedModel ?? config.embedModel,
    // Promotion review rides the extract provider; unset falls back to the extract model.
    reviewModel: settings.reviewModel ?? extractModel,
    openaiBaseUrl: openaiBase(),
    igorAccountId: settings.igorAccountId ?? "",
    allowRemoteLlm: allowRemoteLlm()
  };
}

// Model lists for the settings dropdowns ("the user doesn't know model names" — they pick from a
// list). Each source is degrade-graceful (unreachable → []) and cached ~60s so the settings GET
// doesn't spawn igor / hit /models on every page load.
type IgorModel = { id: string; provider: string; label: string };
const MODEL_LIST_TTL_MS = 60_000;
let igorModelCache: { at: number; models: IgorModel[] } | undefined;
let openaiModelCache: { at: number; base: string; models: string[] } | undefined;

// Igor catalog/account reads use the same typed RPC boundary as extraction. Unavailability is a
// presentation state, never a reason to synthesize a default account or inspect Igor files.
async function listIgorModels(workspace: string): Promise<IgorModel[]> {
  if (igorModelCache && Date.now() - igorModelCache.at < MODEL_LIST_TTL_MS) return igorModelCache.models;
  let models: IgorModel[] = [];
  try {
    models = (await listIgorCatalog({ workspace })).models;
  } catch {
    // The selector presents unavailable and retry; model discovery degrades to an empty list.
  }
  igorModelCache = { at: Date.now(), models };
  return models;
}

async function listIgorAccounts(workspace: string): Promise<IgorAccountList & { error?: string }> {
  try {
    return await listActiveIgorAccounts({ workspace });
  } catch {
    return {
      state: "unavailable",
      data: [],
      error: "Igor accounts are unavailable. Retry after the pinned Igor runtime is installed.",
    };
  }
}

// GET {base}/models on the OpenAI-compatible endpoint. Same T2 boundary as the POST paths: a
// non-loopback base without the opt-in gets no probe and an empty list.
async function listOpenaiModels(): Promise<string[]> {
  const base = openaiBase();
  if (openaiModelCache && openaiModelCache.base === base && Date.now() - openaiModelCache.at < MODEL_LIST_TTL_MS) return openaiModelCache.models;
  let models: string[] = [];
  if (!llmBoundaryError(base, allowRemoteLlm(), "SELF_IMPROVE_OPENAI_BASE_URL", "SELF_IMPROVE_ALLOW_REMOTE_LLM")) {
    try {
      const key = process.env.SELF_IMPROVE_OPENAI_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
      const res = await fetch(`${base}/models`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(3000)
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: Array<Record<string, unknown>> };
        models = (body.data ?? []).map((m) => str(m.id)).filter(Boolean).sort();
      }
    } catch {
      // unreachable endpoint → empty list; the UI says so instead of blocking the panel.
    }
  }
  openaiModelCache = { at: Date.now(), base, models };
  return models;
}

// All locally installed Ollama models (/api/tags) — feeds the model dropdowns in the settings
// panel. Boundary-respecting and degrade-graceful like every other probe.
async function listOllamaModels(config: AppConfig): Promise<string[]> {
  if (config.ollamaHostError) return [];
  try {
    const res = await fetch(`${config.ollamaHost}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return [];
    const body = (await res.json()) as { models?: Array<Record<string, unknown>> };
    return (body.models ?? []).map((m) => str(m.name) || str(m.model)).filter(Boolean);
  } catch {
    return [];
  }
}

// Aggregate llm-usage.jsonl (written by ollama.ts recordUsage) into per-(role, provider) buckets,
// all-time and rolling 24h. Read-only, corrupt lines skipped like every other store read.
async function collectUsage(dataDir: string): Promise<{ last24h: UsageBucket[]; total: UsageBucket[] }> {
  const cutoff = Date.now() - 24 * 3600_000;
  const totals = new Map<string, UsageBucket>();
  const recents = new Map<string, UsageBucket>();
  const add = (map: Map<string, UsageBucket>, role: string, provider: string, prompt: number, completion: number) => {
    const key = `${role}/${provider}`;
    const bucket = map.get(key) ?? { role, provider, calls: 0, promptTokens: 0, completionTokens: 0 };
    bucket.calls += 1;
    bucket.promptTokens += prompt;
    bucket.completionTokens += completion;
    map.set(key, bucket);
  };
  for (const raw of (await readText(join(dataDir, "llm-usage.jsonl"))).split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const rec = JSON.parse(raw) as Record<string, unknown>;
      const role = str(rec.role);
      const provider = str(rec.provider);
      if (!role || !provider) continue;
      const prompt = typeof rec.promptTokens === "number" ? rec.promptTokens : 0;
      const completion = typeof rec.completionTokens === "number" ? rec.completionTokens : 0;
      add(totals, role, provider, prompt, completion);
      const at = Date.parse(str(rec.at));
      if (Number.isFinite(at) && at >= cutoff) add(recents, role, provider, prompt, completion);
    } catch {
      // Skip a corrupt usage line.
    }
  }
  return { last24h: [...recents.values()], total: [...totals.values()] };
}

export type DashboardReadState = {
  now: string;
  dataDir: string;
  timezone: string;
  eventBacklogWarn: number;
  providers: { extract: { provider: string; model: string }; embed: { provider: string; model: string } };
  gpu: GpuInfo;
  ollama: OllamaInfo;
  pipeline: PipelineSnapshot;
  candidates: CandidateRow[];
  candidatesTotal: number;
  logs: string[];
  usage: { last24h: UsageBucket[]; total: UsageBucket[] };
  openCandidateIds: string[];
};

export async function collectReadState(config: AppConfig): Promise<DashboardReadState> {
  const [gpu, ollama, pipeline, cand, logs, usage] = await Promise.all([
    collectGpu(),
    collectBoundedOllama(config),
    collectPipelineSnapshot(config.dataDir),
    collectCandidates(config.dataDir),
    collectLogs(config.dataDir),
    collectUsage(config.dataDir)
  ]);
  const effective = effectiveSettings(config);
  return {
    now: new Date().toISOString(),
    dataDir: config.dataDir,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    eventBacklogWarn: config.eventBacklogWarn,
    providers: {
      extract: { provider: effective.extractProvider, model: effective.extractModel },
      embed: { provider: effective.embedProvider, model: effective.embedModel }
    },
    gpu, ollama, pipeline, logs, usage,
    candidates: cand.rows,
    candidatesTotal: cand.openIds.length,
    openCandidateIds: cand.openIds
  };
}

export async function settingsPayload(config: AppConfig): Promise<string> {
  const [ollamaModels, igorModels, openaiModels, igorAccounts] = await Promise.all([
    listOllamaModels(config),
    listIgorModels(config.dataDir),
    listOpenaiModels(),
    listIgorAccounts(config.dataDir),
  ]);
  return JSON.stringify({
    settings: readSettings(config.dataDir),
    effective: effectiveSettings(config),
    hasApiKey: Boolean(process.env.SELF_IMPROVE_OPENAI_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim()),
    ollamaModels, igorModels, openaiModels, igorAccounts
  });
}
