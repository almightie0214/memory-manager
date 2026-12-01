import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isLearningEvidencePacketV1 } from "./evidence.js";
import { compactLine } from "./text.js";

// A7-T08: not exported — only its own `typeof` derives CheckpointReason; no runtime consumer imports it.
const checkpointReasons = ["hook_stop", "hook_precompact", "explicit_finish_task", "design_decision_evidence", "learning_evidence_import"] as const;

export type CheckpointReason = (typeof checkpointReasons)[number];

export type MemoryCheckpoint = {
  id: string;
  reason: CheckpointReason;
  sourceEventId?: string;
  event?: string;
  receivedAt: string;
  payload?: unknown;
  // P8: the originating raw event's harness/cwd, so drain can bound the extraction window to one
  // project/surface even when several repos share a data dir.
  harness?: string;
  cwd?: string;
};

// A plain relay bookkeeping Stop declares only a worker outcome as {task, result}. Explicit echo/session
// keys make it credit-bearing, so those Stops must survive even without content for candidate extraction.
export function isRelayBookkeepingPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as Record<string, unknown>;
  if (typeof p.task !== "string" || typeof p.result !== "string") return false;
  const creditBearing =
    (typeof p.recallPointer === "string" && p.recallPointer.trim().length > 0) ||
    (typeof p.sessionId === "string" && p.sessionId.trim().length > 0) ||
    (typeof p.session_id === "string" && p.session_id.trim().length > 0) ||
    Array.isArray(p.usedMemoryIds);
  return !creditBearing;
}

export function detectCheckpoint(event: string, payload: unknown): CheckpointReason | undefined {
  // A plain relay bookkeeping Stop always extracts to nothing and credits nothing, so suppress it.
  if (event === "Stop") return isRelayBookkeepingPayload(payload) ? undefined : "hook_stop";
  if (event === "PreCompact") return "hook_precompact";
  if (event === "LearningEvidence" && isLearningEvidencePacketV1(payload)) return "learning_evidence_import";
  // P7: design-decision evidence is only trusted from user-authored prompt/message text, never the
  // whole payload JSON of a tool event (which could match on transcripts, not real decisions).
  if (event === "UserPromptSubmit" && hasDesignDecisionEvidence(userAuthoredText(payload))) return "design_decision_evidence";
  return undefined;
}

export function createCheckpoint(input: Omit<MemoryCheckpoint, "id" | "receivedAt"> & { receivedAt?: string }): MemoryCheckpoint {
  return {
    id: `checkpoint-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
    receivedAt: input.receivedAt ?? new Date().toISOString(),
    reason: input.reason,
    sourceEventId: input.sourceEventId,
    event: input.event,
    payload: input.payload,
    harness: input.harness,
    cwd: input.cwd
  };
}

// User-authored text from a UserPromptSubmit payload. Sanitization may replace a long string with
// a {truncated, preview} object, so unwrap the preview when present.
export function userAuthoredText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const p = payload as Record<string, unknown>;
  return fieldText(p.prompt) || fieldText(p.message);
}

// Unwrap a possibly-sanitized field: a long string becomes {truncated, preview} at persistence time,
// so return the preview when present. Exported as the single unwrap helper store.ts/status.ts reuse.
export function fieldText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { preview?: unknown }).preview === "string") return (value as { preview: string }).preview;
  return "";
}

// Recall-query text for a hook event: the user-authored prompt/message (sanitize-unwrapped) first,
// else the first meaningful string field, else the raw payload capped. A >4000-char prompt is
// stored as {truncated, preview}, so unwrapping via fieldText keeps the query real text instead of
// JSON.stringify noise (review F4).
export function eventText(payload: unknown, raw: string): string {
  const authored = userAuthoredText(payload).trim();
  if (authored) return authored;
  const direct = findString(payload, ["prompt", "message", "input", "text", "command", "summary"]);
  if (direct) return direct;
  if (typeof payload === "object" && payload) return JSON.stringify(payload).slice(0, 4000);
  return raw.slice(0, 4000);
}

function findString(value: unknown, keys: string[]): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const seen = new Set<unknown>();
  const queue: unknown[] = [value];

  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    for (const [key, nested] of Object.entries(current as Record<string, unknown>)) {
      // fieldText unwraps a sanitized {truncated, preview} object, so a truncated field still counts.
      if (keys.includes(key)) {
        const text = fieldText(nested).trim();
        if (text) return text;
      }
      if (typeof nested === "object" && nested) queue.push(nested);
    }
  }

  return undefined;
}

function hasDesignDecisionEvidence(text: string): boolean {
  // A7-T08: case-insensitive so lowercased prose ("we decided…") matches too; ADR stays word-bounded.
  return /\bADR\b|\b(decision|decided|we chose|choose to|chose to)\b/i.test(text);
}

// A recalled memory the smart hook injects. Structural subset of AgentMemory so the hook can pass
// its search hits straight through.
export type RecallMemory = { id: string; title: string; action?: string; lesson?: string; summary?: string; correctionNote?: string };

// R11-K2: a served repo-knowledge hit — a pointer only (repo-relative path + summary line); the repo
// stays the source of truth and the worker reads the file itself.
export type KnowledgePointer = { path: string; summary: string };
const MAX_SERVED_KNOWLEDGE = 5;

// R7-E2: tolerant parse of a file echo — one id per line, whitespace trimmed, blank lines dropped.
// Unknown ids survive here and fail the drain's intersection against injected evidence. Pure so
// verify:offline can assert tolerance without a live drain (window close needs Ollama to advance the
// hook_stop marker, so the credit path itself is integration-only).
export function parseEchoIds(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

// R7-E2 (rung 1): extract every echo nonce a driver-echoed recallPointer names. The driver returns the
// pointer line it injected as OPAQUE bytes — it never parses MM's format. MM owns the format, so the
// nonce parser lives here: MM can change directory layout, filename convention, or pointer wording
// without any driver change. Match-all (not first) so a concatenated multi-pointer string binds every
// nonce it names; separator-agnostic (`/` or `\`, since join() picks per-OS). The nonce is exactly
// randomUUID().slice(0,8) — 8 lowercase hex chars — of a `context/<nonce>.md` path; A7-T08 anchors
// `context` to a path boundary (start/whitespace/separator) so a `context` embedded in another
// segment (e.g. `mycontext/`) can't false-match. Deduped, order-preserving. Pure so verify:offline
// can assert it without a live drain.
export function extractPointerNonces(pointer: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[\s\\/])context[\\/]([0-9a-f]{8})\.md/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(pointer))) {
    const nonce = match[1];
    if (nonce !== undefined && !seen.has(nonce)) {
      seen.add(nonce);
      out.push(nonce);
    }
  }
  return out;
}

// R7-E1: build every artifact of a pull-based recall injection in one pure place. Instead of pushing
// the whole block into the prompt, the hook writes `contextFile` to `<dataDir>/context/<nonce>.md` and
// prints only the one-line `pointer`; the worker follows the pointer, reads the file, and echoes the
// ids it used to `<dataDir>/echo/<nonce>` (the path the file names). The `evidenceEvent` records the
// injected ids plus `echoNonce`/`contextPath` so the drain can bind evidence ↔ context ↔ echo and gate
// credit on injected ∩ echoed. All paths are absolute under dataDir (no dirty worktree / cwd
// collision). Pure (no IO) so verify:offline can assert every artifact without importing hook.ts (its
// top-level await readStdin()/process.exit() make it un-importable — see
// hook-entry-helpers-need-extraction-to-test).
export function buildRecallInjection(
  memories: RecallMemory[],
  meta: { harness?: string; cwd: string; receivedAt: string; dataDir: string; nonce: string; sessionId?: string },
  knowledge: KnowledgePointer[] = [],
  // R11-K3: the miss-channel invitation rides only when this repo has a warmed knowledge corpus (the
  // worker could have consulted docs/knowledge even if ranking served none this call — the survivorship
  // case the miss metric exists for). Off by default so a repo WITHOUT the corpus stays byte-identical
  // to pre-R11 (T02 acceptance): no section, no kn: manifest ids, and no kn: instruction line.
  knowledgeCorpusAvailable = false
): {
  contextPath: string;
  echoPath: string;
  contextFile: string;
  pointer: string;
  knowledgeMarker?: string;
  knowledgePathsMarker?: string;
  evidenceEvent: Record<string, unknown>;
} {
  const servedKnowledge = knowledge.slice(0, MAX_SERVED_KNOWLEDGE);
  // R11-K2: kn: ids JOIN the existing manifest and injected-id set (one echo channel; the K3 drain
  // classifies by prefix). With zero knowledge hits every byte below is identical to pre-R11.
  const injectedMemoryIds = [...memories.map((memory) => memory.id), ...servedKnowledge.map((hit) => `kn:${hit.path}`)];
  const contextPath = join(meta.dataDir, "context", `${meta.nonce}.md`);
  const echoPath = join(meta.dataDir, "echo", meta.nonce);
  const lines = [
    "# Self-Improvement Context",
    "",
    ...memories.map((memory) =>
      `- ${compactLine(memory.title)}: ${compactLine(memory.action || memory.lesson || memory.summary || "")}` +
      // A3-T08: byte-identity preserved when absent — a memory without a correctionNote renders identically.
      (memory.correctionNote ? ` — correction: ${compactLine(memory.correctionNote)}` : ""))
  ];
  if (servedKnowledge.length > 0) {
    lines.push(
      "",
      "## Repo Knowledge",
      "Ranked docs from this repo (the repo is the source of truth) — read the file before relying on its one-line summary:",
      ...servedKnowledge.map((hit) => `- ${hit.path} — ${hit.summary}`)
    );
  }
  const usageEcho = [
    "## Usage Echo",
    "If this task ends successfully and you actually consulted any memory above,",
    `append the ids you used (one per line) to: ${echoPath}`
  ];
  if (knowledgeCorpusAvailable || servedKnowledge.length > 0) {
    // Miss channel: hit data alone is survivorship-biased — it can only see what ranking served, never
    // what the worker needed but found via the full menu or its own digging. Inviting unserved kn: paths
    // is what makes top-k coverage (hit vs miss) measurable. Expected form stated explicitly (repo-relative)
    // so the drain's normalizer resolves it against the index.
    usageEcho.push("Also append kn:docs/knowledge/<file>.md (repo-relative) for any docs/knowledge/ doc you actually consulted this session but was NOT served above.");
  }
  const contextFile = [
    ...lines,
    "",
    "## Recalled Memory IDs",
    injectedMemoryIds.join(", "),
    "",
    ...usageEcho
  ].join("\n");
  const pointer = `Memory context: ${contextPath} — read it before working; it lists recalled memories and how to echo the ids you use.`;
  const knowledgeMarker = servedKnowledge.length > 0 ? `mm-knowledge-served: ${servedKnowledge.length}` : undefined;
  const knowledgePathsMarker = servedKnowledge.length > 0
    ? `mm-knowledge-paths: ${servedKnowledge
      .map((hit) => `kn:${hit.path}`)
      .join(", ")}`
    : undefined;
  return {
    contextPath,
    echoPath,
    contextFile,
    pointer,
    knowledgeMarker,
    knowledgePathsMarker,
    evidenceEvent: {
      event: "MemoryInjection",
      injectedMemoryIds,
      harness: meta.harness,
      cwd: meta.cwd,
      receivedAt: meta.receivedAt,
      echoNonce: meta.nonce,
      contextPath,
      // R7-E2 rung 2: the harness session id (when the payload carried one) lets a Stop with the same id
      // resolve this injection without any driver cooperation.
      sessionId: meta.sessionId
    }
  };
}

// A4-T06: shape the hook's recall log so ONE McpRecall event carries BOTH corpora's ids+scores. The
// hook previously logged only knowledge hits and dropped every memory hit's score via
// `.map(({memory}) => memory)` (contra R11-K3). A zero-hit call (nothing served) still logs — so the
// per-corpus dead-recall RATE stays measurable — but drops the full prompt text that otherwise doubled
// the log on every prompt in a memory-less repo (the common both-miss case). Pure so verify:offline can
// assert it without importing hook.ts.
export function buildRecallLog(
  query: string,
  memoryHits: { id: string; score: number }[],
  knowledgeHits: { path: string; score: number }[]
): { query: string; returnedMemoryIds: string[]; scores: number[] } {
  const anyHit = memoryHits.length > 0 || knowledgeHits.length > 0;
  return {
    query: anyHit ? query : "",
    returnedMemoryIds: [...memoryHits.map((m) => m.id), ...knowledgeHits.map((k) => `kn:${k.path}`)],
    scores: [...memoryHits.map((m) => m.score), ...knowledgeHits.map((k) => k.score)]
  };
}

// R7-E1: orchestrate the pull handoff with fail-open ordering — write the context file FIRST, print the
// pointer only if that write succeeded (a pointer to a file that isn't there is a dangling pointer),
// then record evidence last. A write failure logs via onError and emits nothing: no pointer, and no
// MemoryInjection evidence for an injection the worker never received (which would leave the drain an
// orphan to sweep). IO is injected so verify:offline can drive both branches without touching the disk
// or importing hook.ts. `writeContext` owns its own mkdir; its rejection is the fail-open trigger.
export async function emitRecallInjection(
  memories: RecallMemory[],
  meta: { harness?: string; cwd: string; receivedAt: string; dataDir: string; nonce: string; sessionId?: string },
  io: {
    writeContext: (path: string, content: string) => Promise<void>;
    print: (line: string) => void;
    appendEvidence: (event: Record<string, unknown>) => Promise<void>;
    onError: (error: unknown) => Promise<void>;
  },
  knowledge: KnowledgePointer[] = [],
  knowledgeCorpusAvailable = false
): Promise<void> {
  const { contextPath, contextFile, pointer, knowledgeMarker, knowledgePathsMarker, evidenceEvent } = buildRecallInjection(memories, meta, knowledge, knowledgeCorpusAvailable);
  try {
    await io.writeContext(contextPath, contextFile);
  } catch (error) {
    // Fail-open: context write failed → no pointer (never dangle), no evidence. Log and bail.
    await io.onError(error);
    return;
  }
  io.print(pointer);
  if (knowledgeMarker) io.print(knowledgeMarker);
  if (knowledgePathsMarker) io.print(knowledgePathsMarker);
  await recordInjectionEvidence(evidenceEvent, io.appendEvidence, io.onError);
}

// H2: append the MemoryInjection evidence, fail-open. The block is already on stdout by the time this
// runs, so an evidence-write failure is swallowed locally (logged via onError, never thrown) — it must
// not alter the hook's normal exit/flush path and eat the injection the harness already received.
// Extracted from hook.ts purely so verify:offline can exercise the fail-open branch.
export async function recordInjectionEvidence(
  evidenceEvent: Record<string, unknown>,
  append: (event: Record<string, unknown>) => Promise<void>,
  onError: (error: unknown) => Promise<void>
): Promise<void> {
  try {
    await append(evidenceEvent);
  } catch (error) {
    await onError(error);
  }
}
