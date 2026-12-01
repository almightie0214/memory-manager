#!/usr/bin/env node
// R15-E2: replay eval harness. OFFLINE, propose-only. Given a variant config
// (boost weight / top-k / minScore / embedding source), replays the logged recall calls (the R15-E1
// label artifact) against the indexed corpus and produces a scored report: served-hit ranking quality,
// miss coverage, token budget, pre/post-M129 segmentation, with the sample gate and the pinned
// epistemic limits. Design: docs/design/R15-recall-replay-eval.md §E2, §V.
//
// SERVING PATH UNTOUCHED. This never runs in the hook, never takes a lock, never writes a store file,
// never edits config, never calls the LLM. It reads the E1 artifact + a read-only corpus snapshot and
// prints a report. P3 (never block a turn) is honoured by not being in the serving path at all.
//
// IDENTITY CHECK (the load-bearing sanity pin): replaying the INCUMBENT config must reproduce the
// logged rankings. The replay recovers each served candidate's raw cosine as loggedRankScore /
// incumbentBoost, then re-applies variantBoost. At the incumbent (boostWeight 1) the boost cancels
// EXACTLY (rawCosine × incumbentBoost = loggedRankScore) regardless of corpus accuracy, so the pin
// tests the replay PIPELINE (sort stability, top-k, minScore no-op) independent of corpus drift. If it
// fails, the replay model is wrong and NO variant score is trustworthy.
//
// Honest boundary (§Design decisions): replay is OFF-POLICY over the logged candidate pool. It can
// score SELECTION variants (reorder/filter the served pool) but cannot surface a never-served miss
// (its cosine for that query was never logged) — so "would-have-served" miss coverage is not
// offline-replayable and is emitted as a pinned limit, not a fabricated number. Embedding-source is a
// method-level change (needs re-embedding) → judgment-only, no replay reorder. The graph channel
// (null-score served items) is a different scale and is excluded from the cosine/boost re-rank.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { boostFactor } from "./extraction.js";
import { loadConfig } from "./config.js";
import type { LabelArtifact, LabelCall } from "./label-export.js";

// The corpus fields the boost re-weight needs (a read-only snapshot of the indexed memory). kn: docs
// and any served id absent from the snapshot fall back to boost 1 (knowledge carries no
// importance/usefulness) — the boost cancels at the incumbent, so identity is unaffected.
export type CorpusEntry = { importance: "low" | "medium" | "high" | "critical"; usefulness: number; archiveCandidate: boolean };
export type Corpus = Map<string, CorpusEntry>;

// A replay config point. `boostWeight` scales the boost's deviation from 1: 1 = incumbent, 0 = boost
// OFF (rank by raw cosine), >1 = amplified. `embeddingSource` is recorded but NOT replayed (method-level).
export type ReplayVariant = {
  boostWeight: number;
  topK: number;
  minScore: number;
  embeddingSource: "body" | "summary";
};

export type SegmentName = "pre-M129" | "post-M129";

export type SegmentScore = {
  segment: SegmentName;
  calls: number;
  // §Sample gate: effective sample = calls carrying ≥1 non-vetoed classified echo. Below minSample the
  // segment's scores are honest noise → `sufficient: false` (an "insufficient data" round output).
  effectiveSample: number;
  sufficient: boolean;
  hits: number;
  // Ranking quality: hits still inside the variant's top-k, and their mean reciprocal rank (1/(rank+1)).
  // The incumbent baseline is carried so the human gate reads a DELTA, not an absolute.
  hitsRetained: number;
  displacedHits: number; // a hit that fell out of top-k under the variant (the "displacing existing hits" clause)
  hitMRR: number | null;
  hitMRRIncumbent: number | null;
  misses: number;
  // §Off-policy limit: would-have-served is not offline-replayable (a never-served miss has no logged
  // cosine for this query). null, never a fabricated coverage number. The miss COUNT is honest and kept.
  missCoverage: null;
  // Token-budget proxy = served-item count (top-k is the real lever). Variant vs incumbent.
  servedItems: number;
  servedItemsIncumbent: number;
};

export type ReplayReport = {
  variant: ReplayVariant;
  incumbent: ReplayVariant;
  identityOk: boolean;
  identityMismatches: { nonce: string | null; logged: string[]; replayed: string[] }[];
  segments: SegmentScore[];
  corpusMisses: number; // served ids absent from the corpus snapshot (fail-open; boost 1 assumed)
  undatedCalls: number; // calls with no receivedAt → cannot be segmented, excluded from both segments
  limits: string[];
  note: string;
};

const NOTE =
  "MM recall replay eval (R15-E2). Offline, propose-only, serving path untouched. Scores a selection " +
  "variant over the logged candidate pool; identityOk pins that incumbent replay reproduces the log. " +
  "See docs/design/R15-recall-replay-eval.md §E2.";

const LIMITS = [
  "Would-have-served miss coverage is NOT offline-replayable (a never-served miss has no logged cosine); missCoverage is null, only the miss count is honest.",
  "Boost re-weight (boostWeight != 1) uses CURRENT corpus metadata; usefulness/importance drift since serve time is an approximation (identity at boostWeight 1 is drift-immune — the boost cancels).",
  "Embedding-source is method-level (needs re-embedding) → judgment-only, not replayed here.",
  "Personal memories are hit-only (no miss channel); only kn: docs carry hit+miss.",
  "top-k beyond the logged pool is not replayable (candidates past the incumbent's served slice were never logged); a larger top-k is capped at the logged pool size.",
  "The graph channel (null-score served items) is a different scale and is excluded from the cosine/boost re-rank.",
];

// boostFactor scaled by weight: 1 + weight·(boostFactor − 1). weight 1 → the live boostFactor; weight 0
// → 1 (boost off). Absent memory ⇒ boost 1 (kn: / dropped rows), which the incumbent's own recovery
// also uses, so it cancels in the identity path.
function weightedBoost(entry: CorpusEntry | undefined, weight: number): number {
  if (!entry) return 1;
  return 1 + weight * (boostFactor(entry as any) - 1);
}

// The scored (cosine/boost) subset of a call's served pool, in logged order. Graph-only (null-score)
// items are dropped from the re-rank (different scale). Each carries the recovered raw cosine.
type PoolItem = { id: string; loggedRank: number; rawCosine: number };

function buildPool(call: LabelCall, corpus: Corpus, incumbent: ReplayVariant, corpusMiss: { n: number }): PoolItem[] {
  const pool: PoolItem[] = [];
  for (const s of call.served) {
    if (s.score === null) continue; // graph channel — out of cosine/boost scope.
    const entry = corpus.get(s.id);
    if (!entry) corpusMiss.n += 1;
    const incB = weightedBoost(entry, incumbent.boostWeight);
    pool.push({ id: s.id, loggedRank: s.rank, rawCosine: incB === 0 ? 0 : s.score / incB });
  }
  return pool;
}

// Re-rank the pool under a variant and return the served id order (post minScore + top-k). Stable
// tiebreak by logged rank keeps the incumbent replay byte-identical to the log.
function rerank(pool: PoolItem[], corpus: Corpus, variant: ReplayVariant): string[] {
  const effectiveK = Math.min(variant.topK, pool.length); // top-k beyond the logged pool is not replayable.
  return pool
    .map((p) => ({ p, rankScore: p.rawCosine * weightedBoost(corpus.get(p.id), variant.boostWeight) }))
    .filter(({ p }) => p.rawCosine >= variant.minScore)
    .sort((a, b) => b.rankScore - a.rankScore || a.p.loggedRank - b.p.loggedRank)
    .slice(0, effectiveK)
    .map(({ p }) => p.id);
}

function segmentOf(call: LabelCall, cutoffISO: string): SegmentName | null {
  if (!call.receivedAt) return null;
  return call.receivedAt < cutoffISO ? "pre-M129" : "post-M129";
}

// Non-vetoed echo classifications on a call (vetoed sessions carry no hit/miss signal).
function classified(call: LabelCall): { hits: string[]; misses: string[] } {
  const hits: string[] = [];
  const misses: string[] = [];
  for (const e of call.echoed) {
    if (e.label === "hit") hits.push(e.id);
    else if (e.label === "miss") misses.push(e.id);
  }
  return { hits, misses };
}

// Reciprocal rank of a served id within an ordered served list (1/(rank+1)); 0 if not served.
function reciprocalRank(order: string[], id: string): number {
  const i = order.indexOf(id);
  return i < 0 ? 0 : 1 / (i + 1);
}

export type ReplayOptions = { m129CutoffISO?: string; minSample?: number };

const DEFAULT_CUTOFF = "2026-07-06"; // auto-relay M129 label-semantics change (§Design decisions).
const DEFAULT_MIN_SAMPLE = 10;

// Pure replay. `artifact` = R15-E1 label export; `corpus` = read-only id→metadata snapshot; `variant`
// = the config under test; `incumbent` = the live config (its replay is the identity pin). No IO, no throw.
export function runReplay(input: {
  artifact: LabelArtifact;
  corpus: Corpus;
  variant: ReplayVariant;
  incumbent: ReplayVariant;
  options?: ReplayOptions;
}): ReplayReport {
  const { artifact, corpus, variant, incumbent } = input;
  const cutoff = input.options?.m129CutoffISO ?? DEFAULT_CUTOFF;
  const minSample = input.options?.minSample ?? DEFAULT_MIN_SAMPLE;
  const corpusMiss = { n: 0 };

  // Identity pin + per-segment accumulation in one pass.
  const identityMismatches: ReplayReport["identityMismatches"] = [];
  const acc: Record<SegmentName, SegAcc> = {
    "pre-M129": blankSegment("pre-M129"),
    "post-M129": blankSegment("post-M129"),
  };
  let undated = 0;

  for (const call of artifact.calls) {
    const pool = buildPool(call, corpus, incumbent, corpusMiss);

    // Identity: incumbent replay must reproduce the logged scored-pool order.
    const loggedOrder = pool.map((p) => p.id);
    const incumbentOrder = rerank(pool, corpus, incumbent);
    if (loggedOrder.join("\0") !== incumbentOrder.join("\0")) {
      identityMismatches.push({ nonce: call.nonce, logged: loggedOrder, replayed: incumbentOrder });
    }

    const seg = segmentOf(call, cutoff);
    if (!seg) {
      undated += 1;
      continue;
    }
    const s = acc[seg];
    s.calls += 1;

    const { hits, misses } = classified(call);
    if (hits.length + misses.length > 0) s.effectiveSample += 1;
    s.hits += hits.length;
    s.misses += misses.length;

    const variantOrder = rerank(pool, corpus, variant);
    s.servedItems += variantOrder.length;
    s.servedItemsIncumbent += incumbentOrder.length;

    for (const hit of hits) {
      const inVariant = variantOrder.includes(hit);
      if (inVariant) s.hitsRetained += 1;
      // A hit that WAS in the incumbent's served set but the variant drops out of top-k is displaced.
      else if (incumbentOrder.includes(hit)) s.displacedHits += 1;
      s._mrrVariant += reciprocalRank(variantOrder, hit);
      s._mrrIncumbent += reciprocalRank(incumbentOrder, hit);
    }
  }

  const segments = (["pre-M129", "post-M129"] as SegmentName[]).map((name) => {
    const s = acc[name];
    return finalizeSegment(s, minSample);
  });

  return {
    variant,
    incumbent,
    identityOk: identityMismatches.length === 0,
    identityMismatches,
    segments,
    corpusMisses: corpusMiss.n,
    undatedCalls: undated,
    limits: LIMITS,
    note: NOTE,
  };
}

// Internal accumulator carries running MRR sums; finalizeSegment averages them over hits.
type SegAcc = SegmentScore & { _mrrVariant: number; _mrrIncumbent: number };

function blankSegment(segment: SegmentName): SegAcc {
  return {
    segment,
    calls: 0,
    effectiveSample: 0,
    sufficient: false,
    hits: 0,
    hitsRetained: 0,
    displacedHits: 0,
    hitMRR: null,
    hitMRRIncumbent: null,
    misses: 0,
    missCoverage: null,
    servedItems: 0,
    servedItemsIncumbent: 0,
    _mrrVariant: 0,
    _mrrIncumbent: 0,
  };
}

function finalizeSegment(s: SegAcc, minSample: number): SegmentScore {
  const { _mrrVariant, _mrrIncumbent, ...rest } = s;
  return {
    ...rest,
    sufficient: s.effectiveSample >= minSample,
    hitMRR: s.hits > 0 ? _mrrVariant / s.hits : null,
    hitMRRIncumbent: s.hits > 0 ? _mrrIncumbent / s.hits : null,
  };
}

// ── IO wrapper (read-only: E1 artifact in, report to stdout) ─────────────────────────────────────

// The incumbent config, read from the live config so the identity pin uses the real serving params.
// boostWeight 1 = the live boostFactor; embeddingSource "body" mirrors the store's memorySearchText.
function incumbentFrom(config: { minScore: number }): ReplayVariant {
  return { boostWeight: 1, topK: 5, minScore: config.minScore, embeddingSource: "body" };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const artifactPath = join(config.dataDir, "recall-labels.json");
  const artifact: LabelArtifact = JSON.parse(await readFile(artifactPath, "utf8"));

  // Read-only corpus snapshot from the store's promoted rows (state === "promoted"). kn: served ids
  // are absent → boost 1 (knowledge carries no importance/usefulness), which is exact for identity.
  const { MemoryStore } = await import("./store.js");
  const store = new MemoryStore(config);
  const corpus: Corpus = new Map();
  for (const m of (await store.list()).filter((x) => x.state === "promoted")) {
    corpus.set(m.id, { importance: m.importance, usefulness: m.usefulness, archiveCandidate: m.archiveCandidate });
  }

  const incumbent = incumbentFrom(config);
  // Default variant = incumbent (an identity report). Callers/E3 pass real variants programmatically.
  const report = runReplay({ artifact, corpus, variant: incumbent, incumbent });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (!report.identityOk) {
    process.stderr.write(`replay: IDENTITY CHECK FAILED (${report.identityMismatches.length} mismatched calls) — variant scores are not trustworthy\n`);
    process.exit(2);
  }
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`replay: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
}
