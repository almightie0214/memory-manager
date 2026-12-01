#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildRecallLog, emitRecallInjection, eventText } from "./checkpoints.js";
import { loadConfig } from "./config.js";
import { indexRepoKnowledge, serveRecall } from "./knowledge.js";
import { embedText } from "./ollama.js";
import { sanitizeEventPayload } from "./sanitize.js";
import { MemoryStore } from "./store.js";

// R11-K1: the knowledge-index embed window shares ONE wall-clock deadline measured from here —
// a slow serve phase shrinks the window, never restarts it.
const hookStartedAt = Date.now();
const eventName = process.argv[2] ?? "unknown";
// P8: the harness name is argv[3] (e.g. `hook.js UserPromptSubmit claude`). Recorded on every raw
// event so lazy drain can filter the extraction window to the originating harness.
const harness = process.argv[3];

const HOOK_ERROR_LOG_CAP_LINES = 1000;
const HOOK_ERROR_LOG_CAP_BYTES = 256 * 1024;

const config = loadConfig();

// P3/T3: ONE hard wall-clock deadline for the whole hook — stdin read, store-lock wait, raw-event
// append, recall, and knowledge indexing. If any leg (including a contended .write.lock) runs past
// it, the hook prints nothing and exits 0 (fail-open) — it must never block a turn.
const HOOK_DEADLINE_AT = hookStartedAt + config.hookBudgetMs;
const HOOK_BUDGET = { deadlineAt: HOOK_DEADLINE_AT };

if (config.hookMode === "off") {
  process.exit(0);
}

// T2: a blocked OLLAMA_HOST must never block the turn — record the boundary error in the bounded
// hook-errors log and fail open before any store/Ollama work.
if (config.ollamaHostError) {
  await logHookError("OllamaBoundary", new Error(config.ollamaHostError));
  process.exit(0);
}

const store = new MemoryStore(config);

try {
  await runHook();
} catch (error: any) {
  await logHookError(eventName, error);
} finally {
  // Exit explicitly: an abandoned knowledge embed or a recall that lost the budget race may still
  // have an in-flight embed fetch holding the event loop open. The hook is a fire-and-forget logger;
  // end here (per-embed persist above makes this kill lose at most the one in-flight embed).
  process.exit(0);
}

async function runHook(): Promise<void> {
  const stdin = await readStdin(HOOK_DEADLINE_AT);
  const payload = parseJson(stdin);
  const storedPayload = sanitizeEventPayload(payload ?? stdin);
  const now = new Date().toISOString();

  await store.appendRawEvent({
    event: eventName,
    receivedAt: now,
    cwd: process.cwd(),
    harness,
    payload: storedPayload
  }, HOOK_BUDGET);

  if (config.hookMode !== "smart") return;
  await handleSmartEvent(eventName, storedPayload, stdin, now);

  // R11-K1: maintain the per-project knowledge index AFTER serving (the pointer never waits on new
  // embeds; this call's embeds serve the next call) — and even when recall served nothing, because a
  // relay-only machine with zero personal memories still needs warm-up. Fail-open like the recall path.
  if (eventName !== "UserPromptSubmit") return;
  try {
    await indexRepoKnowledge({
      cwd: process.cwd(),
      dataDir: config.dataDir,
      ollamaHost: config.ollamaHost,
      embedModel: config.embedModel,
      deadlineAt: HOOK_DEADLINE_AT,
      embedBudgetMs: config.knowledgeEmbedMs,
      persist: (indexPath, mutate) => store.updateKnowledgeIndex(indexPath, mutate, HOOK_BUDGET)
    });
  } catch (error: any) {
    await logHookError("KnowledgeIndex", error);
  }
}

async function handleSmartEvent(event: string, payload: unknown, raw: string, now: string): Promise<void> {
  // Hooks are fail-open loggers that inject, not session managers (design D2/D9). The only
  // smart behavior is recall-injection on prompt submit; every other event is logged only.
  if (event !== "UserPromptSubmit") return;
  const text = eventText(payload, raw);
  if (!text) return;

  // P3: promoted-only recall, cross-project (no project/harness narrowing — this is a personal
  // memory layer). Race the serve phase against the hard budget. R11-K2: serveRecall ranks the
  // banked repo-knowledge index against the SAME query embedding memory search uses, and returns
  // undefined only when BOTH corpora miss — the (memory ∪ knowledge) union is the injection
  // trigger, so a relay-only machine with zero personal memories still gets served.
  const raced = await Promise.race([
    serveRecall({
      text,
      cwd: process.cwd(),
      dataDir: config.dataDir,
      embedModel: config.embedModel,
      // A4-T08: the knowledge corpus clears its own (higher) threshold; memory search still filters by
      // config.minScore inside searchMemories below.
      knowledgeMinScore: config.knowledgeMinScore,
      embedQuery: (query) => embedText(config.ollamaHost, config.embedModel, query),
      // A4-T06: carry the SearchResult through (score included) instead of dropping it here — the
      // recall log needs the memory hits' scores, and emitRecallInjection takes the memory below.
      searchMemories: async (query, queryEmbedding) =>
        await store.search(query, { limit: 5, queryEmbedding })
    }),
    new Promise<"budget-lost">((resolve) => setTimeout(() => resolve("budget-lost"), remainingBudgetMs()))
  ]);
  if (raced === "budget-lost") {
    // A4-T06: a serve that loses the budget race was invisible in every log channel (dead-recall by
    // starvation looked identical to a healthy miss). Record a fail-open one-liner — elapsed wall time
    // plus memories.jsonl size, the two knobs behind a slow serve — so it is observable per event.
    await logHookError("RecallBudgetLost", new Error(`elapsed=${Date.now() - hookStartedAt}ms memoriesBytes=${await memoriesFileBytes()}`));
    return;
  }

  // R11-K3: R8-style recall log — memory AND knowledge hits with their scores in ONE entry, INCLUDING
  // zero-hit calls (served undefined ⇒ both corpora missed) so per-corpus dead-recall rate stays
  // measurable. A zero-hit entry drops the prompt text (buildRecallLog) to stop doubling the log on
  // every prompt in a memory-less repo. Fail-open inside logRecall; never blocks the turn.
  const served = raced; // { memories: SearchResult[], knowledge, knowledgeAvailable } | undefined
  const memoryHits = (served?.memories ?? []).map((result) => ({ id: result.memory.id, score: result.score }));
  await store.logRecall({
    tool: "knowledge-recall",
    ...buildRecallLog(text, memoryHits, served?.knowledge ?? []),
    filters: {},
    harness
  }, HOOK_BUDGET);
  if (!served) return;

  // R7-E1: pull, not push. Write the recall block (manifest + Usage Echo instruction) to
  // <dataDir>/context/<nonce>.md and print only a one-line pointer; the worker follows it. Fail-open
  // ordering (write first, pointer only on success, evidence last) lives in emitRecallInjection.
  const nonce = randomUUID().slice(0, 8);
  await emitRecallInjection(
    served.memories.map((result) => result.memory),
    { harness, cwd: process.cwd(), receivedAt: now, dataDir: config.dataDir, nonce, sessionId: extractSessionId(payload) },
    {
      writeContext: async (path, content) => {
        await mkdir(dirname(path), { recursive: true });
        // R7-T05: pre-create the echo dir too. The Usage Echo instruction names <dataDir>/echo/<nonce>;
        // a worker appending there with a bare shell redirect (`>`) does not create parent dirs, so the
        // echo path must be immediately writable (2026-07-02 deploy smoke failed on a missing echo/ dir).
        await mkdir(join(config.dataDir, "echo"), { recursive: true });
        await writeFile(path, content, "utf8");
      },
      print: (line) => process.stdout.write(line + "\n"),
      appendEvidence: (event) => store.appendRawEvent(event, HOOK_BUDGET),
      onError: (error) => logHookError("MemoryInjection", error)
    },
    served.knowledge,
    served.knowledgeAvailable
  );
}

function remainingBudgetMs(): number {
  return Math.max(0, HOOK_DEADLINE_AT - Date.now());
}

// A4-T06: memories.jsonl byte size, the "how much did the serve have to read" knob behind a slow
// recall. Fail-open — an unstattable/absent store reports -1 rather than throwing into the logger.
async function memoriesFileBytes(): Promise<number> {
  try {
    return (await stat(join(config.dataDir, "memories.jsonl"))).size;
  } catch {
    return -1;
  }
}

async function logHookError(event: string, error: unknown): Promise<void> {
  try {
    await mkdir(config.dataDir, { recursive: true });
    const path = join(config.dataDir, "hook-errors.jsonl");
    const line = JSON.stringify({ event, receivedAt: new Date().toISOString(), message: (error as any)?.message ?? String(error) }) + "\n";
    await appendFile(path, line, "utf8");
    const text = await readFile(path, "utf8");
    const lines = text.trimEnd().split(/\r?\n/).filter(Boolean);
    if (lines.length <= HOOK_ERROR_LOG_CAP_LINES && Buffer.byteLength(text, "utf8") <= HOOK_ERROR_LOG_CAP_BYTES) return;
    let kept = lines.slice(-HOOK_ERROR_LOG_CAP_LINES);
    while (kept.length > 1 && Buffer.byteLength(kept.join("\n") + "\n", "utf8") > HOOK_ERROR_LOG_CAP_BYTES) kept = kept.slice(1);
    await writeFile(path, kept.join("\n") + "\n", "utf8");
  } catch {
    // Fail-open logging: hook-errors must never become the hook failure.
  }
}

// R7-E2 rung 2: pull the harness session id out of the triggering prompt payload (Claude Code's
// `session_id`; `sessionId` as a fallback spelling) so the MemoryInjection evidence can carry it and a
// same-session Stop can bind this injection without a driver echoing anything. Absent → undefined.
function extractSessionId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  const id = typeof p.session_id === "string" ? p.session_id : (typeof p.sessionId === "string" ? p.sessionId : undefined);
  return id && id.length > 0 ? id : undefined;
}

function parseJson(input: string): unknown {
  if (!input.trim()) return undefined;
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

async function readStdin(deadlineAt: number): Promise<string> {
  const chunks: Buffer[] = [];
  let timer: NodeJS.Timeout | undefined;
  const body = (async () => {
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  })();
  try {
    return await Promise.race([
      body,
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => reject(new Error("stdin deadline exceeded")), Math.max(0, deadlineAt - Date.now()));
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
