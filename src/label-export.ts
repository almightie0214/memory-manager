#!/usr/bin/env node
// R15-E1: label export. An OFFLINE script that joins the recall data MM already logs into ONE
// machine-readable artifact for the R15 replay eval and auto-relay M139's meta session. Design:
// docs/design/R15-recall-replay-eval.md §E1, §V.
//
// Read-only, no serving-path effect: this reads hook-events.jsonl (+archive), checkpoints.jsonl
// (+archive), usage-labels.jsonl (T8 durable classification records — preferred), and the surviving
// echo/<nonce> files (legacy fallback for nonces with no durable record), then writes ONE artifact. It
// never writes a store source file, never touches the repo, never calls the LLM, never takes a lock.
// Every input degrades gracefully — a missing/corrupt file is skipped with a note, never a crash
// (§E1 fail-open). The format is MM-owned and self-documented in the artifact's own `note`/`limits`;
// consumers read it read-only and, per M139, fail open on its ABSENCE (runlog-only diagnosis).
//
// Pure join (`joinLabels`) is exported and side-effect-free so verify:offline asserts join
// correctness (hit/miss/outcome/veto, normalization) over synthetic fixtures without disk IO; the
// IO wrapper (`main`) only runs when this file is the entry point (isMain guard at the bottom).
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { extractPointerNonces, parseEchoIds } from "./checkpoints.js";
import { normalizeKnPath, projectKey } from "./knowledge.js";
import { loadConfig } from "./config.js";

export const LABEL_FORMAT = "mm-recall-labels";
export const LABEL_VERSION = 1;

// One echoed id with its per-call classification. `hit`/`miss` mirror K3's manifest∩echo test
// (served ⇒ hit, echoed-but-unserved ⇒ miss); `vetoed` is E3's control-plane override — an
// error-outcome session credits nothing, so its echoes carry no hit/miss signal.
export type EchoLabel = { id: string; label: "hit" | "miss" | "vetoed" };

// McpRecall↔MemoryInjection binding coverage. The spine of this export is McpRecall (the ONLY channel
// carrying per-candidate scores); MemoryInjection carries the nonce but no scores. When the deployed
// serving hook predates score logging (a stale install), live sessions emit MemoryInjection with NO
// matching McpRecall, so effectiveSample reads 0 not for lack of data but because the scored channel is
// starved. Surfacing these four counts lets a reader tell "no data" (mcpRecalls≈0, injections≈0) apart
// from "stale-install starvation" (injections high, all unbound). See
// docs/knowledge/recall-label-export-starved-by-stale-installed-hook.md.
export type BindingCoverage = {
  mcpRecalls: number; // spine McpRecall calls (the scored candidate channel)
  memoryInjections: number; // MemoryInjection events carrying an echoNonce
  bound: number; // injections that matched a scored McpRecall (bound → scored)
  unbound: number; // injections with NO matching McpRecall (stale-install: serving hook logs no scores)
};

// T8/P9: one durable classification record, appended to usage-labels.jsonl by drain BEFORE it deletes
// the consumed echo/context files — a normal drain otherwise starves this export of its echo signal.
// `id` is a stable per-record id (dedup across a crash-retry double read); `nonce` keys the record to
// its MemoryInjection/echo pair (dedup when a crash between label append and echo delete re-appends).
export type UsageLabelRecord = {
  id: string;
  nonce: string;
  sessionId?: string;
  cwd?: string;
  servedIds: string[];
  echoedIds: string[];
  hits: string[];
  misses: string[];
  outcome: "success" | "error" | null;
  recordedAt: string;
};

export type LabelCall = {
  receivedAt?: string;
  tool?: string;
  harness?: string;
  cwd?: string;
  // K3 path normalization: the index key for this call's originating cwd. Groups worktree/main and
  // separator/case variants of one repo onto one project (projectKey), so a consumer can segment.
  project?: string;
  // Nonce binding the McpRecall call to its MemoryInjection (hook path). null for a zero-hit call
  // (nothing served ⇒ no injection emitted) or an unmatched log.
  nonce: string | null;
  sessionId?: string;
  // Served candidate pool with rank (log order) + cosine-derived score (null where a channel had none).
  served: { id: string; rank: number; score: number | null }[];
  echoed: EchoLabel[];
  // Drain outcome bound to this call (rung 1 recallPointer nonce, then rung 2 sessionId). null when
  // no keyed hook_stop names it — the temporal rung-3 window is deliberately not replayed offline.
  outcome: "success" | "error" | null;
  // E3: an "error" outcome vetoes the resolved set. Recorded so the eval excludes vetoed echoes.
  vetoed: boolean;
};

export type LabelArtifact = {
  format: typeof LABEL_FORMAT;
  version: typeof LABEL_VERSION;
  note: string;
  limits: string[];
  calls: LabelCall[];
  // McpRecall↔MemoryInjection binding coverage — distinguishes "no data" from "stale-install starvation"
  // (many injections, none bound to a scored recall). Read by the E3 report's sample gate.
  binding: BindingCoverage;
  // Fail-open provenance: inputs skipped (unparseable/shape-invalid), so a consumer sees coverage,
  // never a silent truncation.
  skipped: { reason: string; count: number }[];
};

type Rec = Record<string, unknown>;

const NOTE =
  "MM-owned recall label export (R15-E1). One row per logged recall call joining served " +
  "candidates+scores (McpRecall), the injection nonce (MemoryInjection), echo classification (K3 " +
  "hit/miss — durable usage-labels.jsonl records first, surviving echo files as legacy fallback), " +
  "and the drain outcome (E3 veto applied). The `binding` block counts " +
  "spine McpRecall calls vs MemoryInjection events and their bound/unbound split — many injections but " +
  "~0 McpRecall means a stale-installed serving hook logging no scores, not a data shortage. Read-only; " +
  "absence is fail-open for consumers. See docs/design/R15-recall-replay-eval.md.";

// §Design decisions — pinned epistemic limits, emitted in every artifact so a consumer never over-reads it.
const LIMITS = [
  "Personal memories have NO miss channel (hit-only, survivorship); only kn: docs carry hit+miss.",
  "Off-policy: labels score selection over the logged candidate pool only, not method-level changes.",
  "Outcome binding is keyed (rung 1 recallPointer nonce, rung 2 sessionId); the temporal rung-3 window is not replayed.",
  "Post-M129 label semantics: statically-pinned contract-triggered docs no longer echo as miss; segment pre/post-M129 before trusting the miss signal.",
  "Vetoed (error-outcome) echoes carry no hit/miss signal.",
];

// Deep-equal two string-id arrays (served vs injected) — the join key linking one hook invocation's
// McpRecall (scores, no nonce) to its MemoryInjection (nonce, no scores).
function sameIds(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// Pure join. `events` = parsed hook-events (live+archive, deduped by caller); `checkpoints` = parsed
// checkpoints; `echoes` = surviving echo files (nonce → echoed ids). No IO, no throw: a shape-invalid
// record is skipped and tallied, never crashes the round (§E1 fail-open).
export function joinLabels(input: {
  events: Rec[];
  checkpoints: Rec[];
  echoes: Map<string, string[]>;
  // T8: durable usage-labels.jsonl records. Preferred over `echoes` (the legacy surviving-file channel)
  // for any nonce they cover, so a drain that consumed the echo files no longer starves the export.
  usageLabels?: Rec[];
}): LabelArtifact {
  const skipped = new Map<string, number>();
  const bump = (reason: string) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);

  // T8: index durable records — dedup by record id (a torn read/concat can repeat a line), then by
  // nonce (a crash between label append and echo delete re-appends a fresh-id record for the same
  // nonce on retry; last record wins). A nonce with a durable record NEVER also reads its surviving
  // echo file, so the crash window can't double-count.
  const durableByNonce = new Map<string, { echoed: string[]; outcome: "success" | "error" | null }>();
  {
    const seenIds = new Set<string>();
    for (const rec of input.usageLabels ?? []) {
      const id = str(rec.id);
      if (id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      const nonce = str(rec.nonce);
      if (!nonce) {
        bump("usage-label without nonce");
        continue;
      }
      const echoed = Array.isArray(rec.echoedIds) ? rec.echoedIds.filter((v): v is string => typeof v === "string") : [];
      const outcome = rec.outcome === "success" || rec.outcome === "error" ? rec.outcome : null;
      durableByNonce.set(nonce, { echoed, outcome });
    }
  }

  // Outcome index from keyed hook_stop checkpoints. Later checkpoints win (most recent outcome).
  // A checkpoint may key by sessionId (rung 2) and/or by the recallPointer nonces it echoed (rung 1).
  const outcomeByNonce = new Map<string, "success" | "error">();
  const outcomeBySession = new Map<string, "success" | "error">();
  for (const cp of input.checkpoints) {
    const payload = cp.payload && typeof cp.payload === "object" ? (cp.payload as Rec) : undefined;
    if (!payload) continue;
    const outcome = payload.sessionOutcome;
    if (outcome !== "success" && outcome !== "error") continue;
    // Claude's canonical Stop payload spells it session_id; sessionId is only the fallback spelling.
    // Mirror store.ts resolveInjectionSet / hook.ts extractSessionId, or a Claude error session's veto
    // is silently missed (rung-2 outcome never binds).
    const sessionId = str(payload.session_id) ?? str(payload.sessionId);
    if (sessionId) outcomeBySession.set(sessionId, outcome);
    const pointer = str(payload.recallPointer);
    if (pointer) for (const nonce of extractPointerNonces(pointer)) outcomeByNonce.set(nonce, outcome);
  }

  // ONE ordered pass over the log. Spine = McpRecall calls (includes zero-hit calls:
  // returnedMemoryIds === []). Each MemoryInjection binds to the nearest PRECEDING still-unmatched
  // McpRecall with an identical served id list + same cwd — one hook invocation emits McpRecall then
  // its MemoryInjection adjacently. Single-pass + "unmatched so far" is what keeps a later same-ids
  // call from stealing an earlier injection's nonce (two serial recalls of the same ids on one cwd).
  const calls: LabelCall[] = [];
  const unmatched: { call: LabelCall; ids: string[]; cwd?: string }[] = [];
  // Binding coverage tallies (mcpRecalls = calls.length). An injection with no matching McpRecall is
  // counted as unbound (memoryInjections − bound), never silently dropped — that count is the
  // stale-install signal (serving hook logs injections but no scores).
  let memoryInjections = 0;
  let bound = 0;
  for (const ev of input.events) {
    if (ev.event === "McpRecall") {
      // P9: drain's kn: hit/miss classification log (tool "knowledge-echo") carries knowledgeHits/
      // knowledgeMisses and NO returnedMemoryIds by design — it is not a serving call, so exclude it
      // from the spine without tallying it shape-invalid (the durable usage label carries its signal).
      if (ev.tool === "knowledge-echo") continue;
      const served = ev.returnedMemoryIds;
      if (!Array.isArray(served)) {
        bump("McpRecall with non-array returnedMemoryIds");
        continue;
      }
      const ids = served.filter((id): id is string => typeof id === "string");
      const scores = Array.isArray(ev.scores) ? ev.scores : [];
      const cwd = str(ev.cwd);
      const call: LabelCall = {
        receivedAt: str(ev.receivedAt),
        tool: str(ev.tool),
        harness: str(ev.harness),
        cwd,
        project: cwd ? projectKey(cwd) : undefined,
        nonce: null,
        served: ids.map((id, rank) => ({ id, rank, score: typeof scores[rank] === "number" ? (scores[rank] as number) : null })),
        echoed: [],
        outcome: null,
        vetoed: false,
      };
      calls.push(call);
      unmatched.push({ call, ids, cwd });
    } else if (ev.event === "MemoryInjection") {
      const nonce = str(ev.echoNonce);
      if (!nonce) continue;
      memoryInjections += 1;
      const injected = ev.injectedMemoryIds;
      const cwd = str(ev.cwd);
      for (let i = unmatched.length - 1; i >= 0; i--) {
        const cand = unmatched[i]!;
        if (cand.cwd !== cwd || !sameIds(cand.ids, injected)) continue;
        cand.call.nonce = nonce;
        cand.call.sessionId = str(ev.sessionId);
        unmatched.splice(i, 1);
        bound += 1;
        break;
      }
    }
  }

  // Classify echoes + bind outcome/veto per call. Durable record first (it captured the drain-time
  // outcome and echo before deletion), then the keyed checkpoint outcome, then null.
  for (const call of calls) {
    const durable = call.nonce !== null ? durableByNonce.get(call.nonce) : undefined;
    call.outcome =
      durable?.outcome ??
      (call.nonce !== null ? outcomeByNonce.get(call.nonce) : undefined) ??
      (call.sessionId ? outcomeBySession.get(call.sessionId) : undefined) ??
      null;
    call.vetoed = call.outcome === "error";

    if (call.nonce === null) continue;
    const echoed = durable ? durable.echoed : input.echoes.get(call.nonce);
    if (!echoed) continue;
    // Served manifest for hit/miss: kn: paths normalized to the K3 index-relative form (backslash /
    // absolute / worktree / case variants collapse) so an echo can't silently miss the manifest.
    const manifest = new Set(call.served.map((s) => (s.id.startsWith("kn:") ? `kn:${normalizeKnPath(s.id.slice(3))}` : s.id)));
    for (const raw of echoed) {
      const isKn = raw.startsWith("kn:");
      const id = isKn ? `kn:${normalizeKnPath(raw.slice(3))}` : raw;
      const inManifest = manifest.has(id);
      // Personal memories have NO miss channel (survivorship — a worker can't self-discover an unshown
      // memory), so an unserved personal echo carries no honest signal and is dropped — matching drain,
      // where markSuccessfulUse only credits in-manifest ids and never records a personal miss. kn:
      // docs carry hit+miss (the Usage Echo invites unserved kn: paths).
      if (!inManifest && !isKn) continue;
      call.echoed.push({ id, label: call.vetoed ? "vetoed" : inManifest ? "hit" : "miss" });
    }
  }

  return {
    format: LABEL_FORMAT,
    version: LABEL_VERSION,
    note: NOTE,
    limits: LIMITS,
    calls,
    binding: { mcpRecalls: calls.length, memoryInjections, bound, unbound: memoryInjections - bound },
    skipped: [...skipped].map(([reason, count]) => ({ reason, count })),
  };
}

// ── IO wrapper (read-only inputs, single artifact write) ─────────────────────────────────────────

// Parse a JSONL file fail-open: missing/unreadable → []; a corrupt line is skipped (not fatal).
async function readJsonl(path: string): Promise<Rec[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const out: Rec[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === "object") out.push(rec as Rec);
    } catch {
      // Corrupt line — skip; the store quarantines it elsewhere.
    }
  }
  return out;
}

// live + archive, deduped by event id (readWithArchive-style concat has no dedup — a rotated event
// can appear in both, and an undeduped spine would double-count the call).
async function readLog(dataDir: string, live: string, archive: string): Promise<Rec[]> {
  const merged = [...(await readJsonl(join(dataDir, archive))), ...(await readJsonl(join(dataDir, live)))];
  const seen = new Set<string>();
  const out: Rec[] = [];
  for (const rec of merged) {
    const id = str(rec.id);
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(rec);
  }
  return out;
}

// Surviving echo files: echo/<nonce> whose credit hasn't drained yet (drain deletes on credit/veto).
async function readEchoes(dataDir: string): Promise<Map<string, string[]>> {
  const echoes = new Map<string, string[]>();
  let names: string[];
  try {
    names = await readdir(join(dataDir, "echo"));
  } catch {
    return echoes; // no echo dir → none survive (all drained), fail-open.
  }
  for (const nonce of names) {
    try {
      echoes.set(nonce, parseEchoIds(await readFile(join(dataDir, "echo", nonce), "utf8")));
    } catch {
      // Unreadable echo file — skip; its call simply carries no echo classification.
    }
  }
  return echoes;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const [events, checkpoints, echoes, usageLabels] = await Promise.all([
    readLog(config.dataDir, "hook-events.jsonl", "hook-events.archive.jsonl"),
    readLog(config.dataDir, "checkpoints.jsonl", "checkpoints.archive.jsonl"),
    readEchoes(config.dataDir),
    // T8: durable classification records (drain appends before consuming echo files). Missing file →
    // [] (pre-T8 data dir), and joinLabels falls back to the surviving echo files — fail-open.
    readJsonl(join(config.dataDir, "usage-labels.jsonl")),
  ]);
  const artifact = { ...joinLabels({ events, checkpoints, echoes, usageLabels }), generatedAt: new Date().toISOString() };
  const outPath = join(config.dataDir, "recall-labels.json");
  // Atomic publish: write a sibling temp then rename, so a consumer never reads a torn artifact.
  const tmp = `${outPath}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(artifact, null, 2) + "\n", "utf8");
  await rename(tmp, outPath);
  process.stdout.write(`label-export: ${artifact.calls.length} calls → ${outPath}\n`);
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`label-export: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
}
