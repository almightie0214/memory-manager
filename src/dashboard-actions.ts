import { fileURLToPath } from "node:url";
import type { AppConfig } from "./config.js";
import { generateJson } from "./ollama.js";
import type { MemoryStore } from "./store.js";
import {
  collectCandidates,
  effectiveSettings,
  type CandidateRow,
  type DrainState,
  type ReviewState,
  type ReviewVerdict
} from "./dashboard-state.js";

const str = (value: unknown): string => (typeof value === "string" ? value : "");

// ── actions (drain trigger + promotion review) ───────────────────────────────────────────────────
// These are the dashboard's only state-changing endpoints besides settings; the same POST guard
// (loopback Host, same-origin, JSON-only) applies — a drive-by page must not be able to drain the
// queue or promote memories.

// One drain at a time, run as the existing CLI (dist/drain.js) in a child process so the server
// stays responsive and drain keeps its own locking/reporting. State is per-server-process.
const drainState: DrainState = { running: false };

export function startDrain(config: AppConfig): boolean {
  if (drainState.running) return false;
  drainState.running = true;
  drainState.startedAt = new Date().toISOString();
  drainState.lastReport = undefined;
  drainState.lastExit = undefined;
  import("node:child_process").then(({ spawn }) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./drain.js", import.meta.url))], {
      env: { ...process.env, MEMORY_MANAGER_DATA_DIR: config.dataDir },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    // ponytail: no hard timeout — a long drain is legitimate (LLM extractions); `running` stays
    // visible in the UI and the store's own drain lock protects against overlap.
    child.on("error", (error) => {
      drainState.running = false;
      drainState.finishedAt = new Date().toISOString();
      drainState.lastExit = -1;
      drainState.lastReport = `could not start drain: ${error.message}`;
    });
    child.on("close", (code) => {
      drainState.running = false;
      drainState.finishedAt = new Date().toISOString();
      drainState.lastExit = code ?? -1;
      const lines = out.split(/\r?\n/).filter((l) => l.trim());
      drainState.lastReport = lines.slice(-3).join(" ").slice(0, 500) || `exit code ${code}`;
    });
  }).catch((error) => {
    drainState.running = false;
    drainState.lastExit = -1;
    drainState.lastReport = `could not start drain: ${error instanceof Error ? error.message : String(error)}`;
  });
  return true;
}

// ── LLM promotion review ─────────────────────────────────────────────────────────────────────────
// One review at a time, async like drain; verdicts land in reviewState and ride /api/state. The
// model only SUGGESTS — applying verdicts goes through the same /api/candidate-action gate as a
// human click, so the trust boundary (explicit promotion) is unchanged.
const reviewState: ReviewState = { running: false };
// Cooperative stop: checked between chunks (an in-flight LLM call finishes first, ≤ one generate
// timeout). Verdicts landed so far survive — applying them shrinks the queue, so the NEXT review
// naturally continues with whatever is still open; no resume bookkeeping needed.
let reviewCancelRequested = false;

export function stopLlmReview(): boolean {
  if (!reviewState.running) return false;
  reviewCancelRequested = true;
  return true;
}

function reviewPrompt(candidates: CandidateRow[]): string {
  return [
    "You are the promotion reviewer for a personal agent-memory store. Each candidate below was auto-extracted from coding-session logs and is waiting for review.",
    'Verdicts: "promote" = durable, reusable, specific knowledge that will help future sessions (tool behaviors, root causes, stable decisions, user preferences).',
    '"reject" = noise: session-bound status/progress notes, one-off task outcomes, duplicates, vague or ephemeral facts. In particular, reject one-off operational instructions tied to a specific past milestone/task id (e.g. "after landing M218, rebuild the server") — status, not knowledge. Distrust candidates whose evidenceChars is small: a claim with almost no grounding evidence is noise unless the claim itself is obviously durable.',
    '"keep" = genuinely uncertain; leave for a human.',
    'Answer immediately in your first response with JSON only — no tools, no preamble: {"verdicts":[{"id":"<id>","verdict":"promote"|"reject"|"keep","reason":"<one short sentence>"}]} covering every candidate id exactly once.',
    "Candidates:",
    JSON.stringify(candidates.map((c) => ({
      id: c.id, kind: c.kind, state: c.state, project: c.project, title: c.title, summary: c.summary,
      lesson: c.lesson, futureUse: c.futureUse,
      stability: c.stability, confidence: c.confidence, specificity: c.specificity, evidenceChars: c.evidenceLength
    })))
  ].join("\n");
}

// Deterministic hard negatives — no judgment call needed, so no LLM tokens spent. Auto-reject only:
// auto-PROMOTE would trust the extractor's self-graded signals, which is circular.
const THIN_EVIDENCE_CHARS = 40;
function autoReject(c: CandidateRow): string | undefined {
  if (c.evidenceLength < THIN_EVIDENCE_CHARS) return `auto: thin evidence (${c.evidenceLength} chars) — nothing grounds this claim`;
  if (c.ephemeral) return "auto: extractor marked it ephemeral";
  return undefined;
}

export function startLlmReview(config: AppConfig): { started: boolean; error?: string } {
  if (reviewState.running) return { started: false, error: "review already running" };
  reviewState.running = true;
  reviewState.startedAt = new Date().toISOString();
  reviewState.error = undefined;
  reviewState.verdicts = undefined;
  reviewState.stopped = undefined;
  reviewCancelRequested = false;
  void (async () => {
    try {
      // Review the WHOLE open set, not the table's 30-row page — the auto-reject pre-pass is free
      // and the chunk loop scales; a page-scoped review silently leaves the backlog untouched.
      const { rows: candidates } = await collectCandidates(config.dataDir, Number.MAX_SAFE_INTEGER);
      if (candidates.length === 0) throw new Error("review queue is empty");
      const model = effectiveSettings(config).reviewModel;
      reviewState.model = model;
      // Deterministic pre-pass: hard negatives are rejected mechanically and never reach the model.
      const verdicts: ReviewVerdict[] = [];
      const llmBound: CandidateRow[] = [];
      for (const c of candidates) {
        const reason = autoReject(c);
        if (reason) verdicts.push({ id: c.id, verdict: "reject", reason });
        else llmBound.push(c);
      }
      reviewState.verdicts = [...verdicts];
      // Chunked so one call stays inside the generate timeout (a 30-candidate batch blew the 60s
      // igor deadline in dogfooding). Verdicts land per chunk — the UI shows progress live — and
      // one failed chunk keeps the others' verdicts instead of voiding the whole review.
      const CHUNK = 10;
      let failedChunks = 0;
      let lastError = "";
      for (let i = 0; i < llmBound.length; i += CHUNK) {
        if (reviewCancelRequested) {
          reviewState.stopped = true;
          break;
        }
        const chunk = llmBound.slice(i, i + CHUNK);
        try {
          const raw = (await generateJson(config.ollamaHost, model, reviewPrompt(chunk), {
            num_predict: 4096,
            // Queue review is MM-owned work rather than checkpoint extraction; make that workspace
            // policy explicit instead of inheriting the dashboard process cwd.
            workspace: config.dataDir,
          })) as { verdicts?: unknown };
          const open = new Set(chunk.map((c) => c.id));
          for (const item of Array.isArray(raw?.verdicts) ? raw.verdicts : []) {
            const rec = item as Record<string, unknown>;
            const id = str(rec.id);
            const verdict = str(rec.verdict);
            // Hallucinated ids or verdict values are dropped, and one verdict per id (first wins).
            if (!open.has(id) || !(verdict === "promote" || verdict === "reject" || verdict === "keep")) continue;
            open.delete(id);
            verdicts.push({ id, verdict, reason: str(rec.reason).slice(0, 300) });
          }
          reviewState.verdicts = [...verdicts];
        } catch (error) {
          failedChunks += 1;
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
      if (verdicts.length === 0 && !reviewState.stopped) throw new Error(lastError || "model returned no usable verdicts");
      reviewState.verdicts = verdicts;
      if (failedChunks > 0) reviewState.error = `${failedChunks} chunk(s) failed (${lastError}) — partial verdicts`;
    } catch (error) {
      reviewState.error = error instanceof Error ? error.message : String(error);
    } finally {
      reviewState.running = false;
      reviewState.finishedAt = new Date().toISOString();
    }
  })();
  return { started: true };
}

// Promotion review on one candidate. Mirrors the MCP tool semantics: gate-failed rows go through
// acceptCandidate (creates a validated memory) and memory-backed rows through transitionMemory —
// promotion stays the same explicit trust gate, this is just a UI for the human reviewer.
export async function candidateAction(store: MemoryStore, id: string, action: "promote" | "reject", reason: string): Promise<{ ok?: string; error?: string }> {
  const candidates = await store.listCandidates({});
  const candidate = candidates.find((c) => c.id === id);
  if (!candidate) return { error: `unknown candidate ${id}` };

  if (action === "reject") {
    if (candidate.memoryId) {
      const { memory } = await store.transitionMemory(candidate.memoryId, "deprecated", reason);
      return memory ? { ok: `memory ${candidate.memoryId} deprecated` } : { error: `memory ${candidate.memoryId} not found` };
    }
    const { candidate: rejected } = await store.rejectCandidate(id, reason);
    return rejected ? { ok: `candidate ${id} rejected` } : { error: `candidate ${id} not found` };
  }

  let memoryId = candidate.memoryId;
  if (!memoryId) {
    const { memory } = await store.acceptCandidate(id, reason);
    if (!memory) return { error: `could not accept candidate ${id} (see candidate-errors.jsonl)` };
    memoryId = memory.id;
  }
  try {
    const { memory } = await store.transitionMemory(memoryId, "promoted", reason);
    if (!memory) return { error: `memory ${memoryId} not found` };
  } catch {
    // Memory still in "candidate" state — walk it through the explicit two-step gate.
    await store.transitionMemory(memoryId, "validated", reason);
    await store.transitionMemory(memoryId, "promoted", reason);
  }
  return { ok: `memory ${memoryId} promoted` };
}

export function collectActivityState(openIds: readonly string[]): { drain: DrainState; review: ReviewState } {
  const openSet = new Set(openIds);
  return {
    drain: { ...drainState },
    review: {
      ...reviewState,
      ...(reviewState.verdicts ? { verdicts: reviewState.verdicts.filter((verdict) => openSet.has(verdict.id)) } : {}),
      ...(reviewState.running && reviewCancelRequested ? { stopping: true } : {})
    }
  };
}
