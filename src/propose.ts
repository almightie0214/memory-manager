#!/usr/bin/env node
// R15-E3: first proposal round — usefulness boost. OFFLINE, PROPOSE-ONLY. Runs the R15-E2 replay
// harness over a sweep of usefulness-boost variants and renders a human-gateable proposal doc (scores,
// pinned limits, recommendation) OR an honest "insufficient sample" report. Design:
// docs/design/R15-recall-replay-eval.md §E3, §V.
//
// PROPOSE-ONLY (§Design decisions): a round's output is a proposal doc under docs/proposals/ with
// `status: pending`; a human flips it to adopted/rejected. Deployment of any winning boost variant is a
// SEPARATE follow-up milestone after the gate — this milestone never edits config and never touches the
// serving/hook path. The proposal doc follows the shared convention pinned in auto-relay M139 §Scope 2
// (docs/proposals/<date>-*.md + status frontmatter) so M140's sidebar badge surfaces MM proposals too.
//
// HONEST BRANCHES (never confident noise):
//  - Identity FAIL → the replay model is wrong; no variant score is trustworthy. The doc says so and
//    recommends fixing the replay before any boost decision.
//  - No segment clears the sample gate → an "insufficient sample" round output (a valid honest result).
//  - Otherwise → a scored table + a JUDGMENT-GATED recommendation. The actual R11 lever (would a bigger
//    boost SURFACE the known misses) is NOT offline-replayable (missCoverage null — a never-served miss
//    has no logged cosine), so even the best replayable signal only pins hit displacement, never miss
//    coverage. The recommendation always defers the miss question to the human gate / an online follow-up.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { runReplay } from "./replay.js";
import type { Corpus, ReplayReport, ReplayVariant, SegmentName, SegmentScore } from "./replay.js";
import type { BindingCoverage, LabelArtifact } from "./label-export.js";

// The usefulness-boost sweep: boostWeight scales the live boostFactor's deviation from 1. 0 = boost OFF
// (rank by raw cosine), 1 = incumbent, >1 = amplified. top-k/minScore/embeddingSource held at incumbent
// so the ONLY moving lever is the boost — the round scores exactly R11's deferred usefulness boost.
export const BOOST_SWEEP = [0, 0.5, 1.5, 2] as const;

// Segment the recommendation reads: post-M129 is the clean signal (statically-pinned contract docs no
// longer echo as miss). Fall back to pre-M129 only if post is unavailable but pre is sufficient.
const RECO_SEGMENT: SegmentName = "post-M129";

export type ProposalInput = {
  // One replay report per variant in the sweep (each carries its own `.variant` and shared `.incumbent`).
  // The incumbent's own report (boostWeight 1) is expected in the set as the baseline row.
  reports: ReplayReport[];
  generatedAt?: string;
  // R15-E1 artifact-level McpRecall↔MemoryInjection coverage. Optional (fail-open: an old artifact with
  // no binding block still renders — the coverage section is simply omitted).
  binding?: BindingCoverage;
};

function fmt(n: number | null, digits = 3): string {
  return n === null ? "—" : n.toFixed(digits);
}

function seg(report: ReplayReport, name: SegmentName): SegmentScore | undefined {
  return report.segments.find((s) => s.segment === name);
}

// Pick the segment the recommendation reads: prefer post-M129, fall back to pre-M129. The sample gate
// is per-segment and variant-independent, so it is read off the resolved incumbent report — the SAME
// report `base`/`gate` read, so the two never diverge.
function pickSegment(incumbent: ReplayReport): { name: SegmentName; sufficient: boolean } {
  const post = seg(incumbent, "post-M129");
  if (post && post.sufficient) return { name: "post-M129", sufficient: true };
  const pre = seg(incumbent, "pre-M129");
  if (pre && pre.sufficient) return { name: "pre-M129", sufficient: true };
  return { name: RECO_SEGMENT, sufficient: false };
}

// Pure. Renders the proposal markdown from the sweep's reports. No IO, no throw. The doc is always
// `status: pending` (human-gated); the BODY differs by branch (identity-fail / insufficient / scored).
export function buildProposalDoc(input: ProposalInput): string {
  const { reports } = input;
  const generatedAt = input.generatedAt ?? "unknown";
  const date = generatedAt.slice(0, 10);
  const first = reports[0];
  if (!first) return "---\nstatus: pending\nmilestone: R15-E3\n---\n\n# R15-E3 — empty round (no replay reports)\n";
  const incumbent = reports.find((r) => r.variant.boostWeight === 1) ?? first;
  const identityOk = reports.every((r) => r.identityOk);
  const picked = pickSegment(incumbent);

  const fm = [
    "---",
    "status: pending",
    "milestone: R15-E3",
    `date: ${date}`,
    "lever: usefulness-boost",
    "supersedes: none",
    "---",
    "",
  ];

  const head = [
    `# R15-E3 — usefulness boost proposal round (${date})`,
    "",
    "Offline replay eval (R15-E2) over usefulness-boost variants. **Propose-only**: adoption and",
    "deployment of any winning variant is a **separate follow-up milestone** after this human gate —",
    "this round never edits config and never touches the serving/hook path.",
    "See `docs/design/R15-recall-replay-eval.md` §E3.",
    "",
    "## Round inputs",
    "",
    `- Boost sweep (boostWeight): ${reports.map((r) => r.variant.boostWeight).join(", ")} (incumbent = 1)`,
    `- Held at incumbent: topK=${incumbent.incumbent.topK}, minScore=${incumbent.incumbent.minScore}, embeddingSource=${incumbent.incumbent.embeddingSource}`,
    `- Undated calls (excluded from both segments): ${incumbent.undatedCalls}`,
    `- Corpus-miss served ids (absent from snapshot → boost 1 assumed): ${incumbent.corpusMisses}`,
    `- Identity check (incumbent replay reproduces the log): ${identityOk ? "**PASS**" : "**FAIL**"}`,
    "",
  ];

  // Binding coverage (McpRecall↔MemoryInjection) — read off the E1 artifact, not the replay. Surfaced
  // in every branch so a reader can tell a scored round apart from a starved one. Fail-open: an old
  // artifact with no binding block omits the section entirely.
  const binding = input.binding;
  const bindingBlock = binding
    ? [
        "## Binding coverage (McpRecall ↔ MemoryInjection)",
        "",
        `- spine McpRecall calls (scored channel): ${binding.mcpRecalls}`,
        `- MemoryInjection events: ${binding.memoryInjections}`,
        `- bound (injection matched a scored McpRecall): ${binding.bound}`,
        `- unbound (injection with NO McpRecall — serving hook logged no scores): ${binding.unbound}`,
        "",
      ]
    : [];
  // Stale-install: injections exist but the scored spine (McpRecall) is ABSENT → the serving hook logs
  // injections with no per-candidate scores (it predates score logging). effectiveSample=0 here is
  // starvation, not a data shortage — a distinct diagnosis with an operator fix. Require mcpRecalls===0:
  // an all-unbound round WITH scored McpRecall present is a binding failure (torn log / key mismatch),
  // NOT a stale install, and must not be sent to the installer re-copy fix.
  const staleInstall = !!binding && binding.memoryInjections > 0 && binding.bound === 0 && binding.mcpRecalls === 0;
  const staleNote = staleInstall
    ? [
        "**⚠ STALE-INSTALL, NOT A DATA SHORTAGE.** The binding coverage above shows",
        `${binding!.memoryInjections} MemoryInjection event(s) but **${binding!.bound} bound** to a scored`,
        "McpRecall — the deployed serving hook is logging injections with no per-candidate scores (it",
        "predates score logging). effectiveSample reads 0 because the scored channel is starved, not",
        "because data is thin. **Fix:** re-deploy the hook via the installer re-copy (rebuilding `dist`",
        "alone is not enough — the installed copy runs, not the repo `dist`). Past serves cannot be",
        "backfilled (no logged cosine). See",
        "`docs/knowledge/recall-label-export-starved-by-stale-installed-hook.md`.",
        "",
      ]
    : [];

  // Sample-gate table (segment-level; identical across variants → read off the incumbent report).
  const gate = [
    "## Sample gate",
    "",
    "| segment | calls | effectiveSample | sufficient |",
    "| --- | --- | --- | --- |",
    ...(["pre-M129", "post-M129"] as SegmentName[]).map((name) => {
      const s = seg(incumbent, name);
      return `| ${name} | ${s?.calls ?? 0} | ${s?.effectiveSample ?? 0} | ${s?.sufficient ? "yes" : "no"} |`;
    }),
    "",
  ];

  const limits = ["## Pinned limits", "", ...incumbent.limits.map((l) => `- ${l}`), ""];

  // ── Branch 1: identity FAIL → untrustworthy, no variant score. ──
  if (!identityOk) {
    return [
      ...fm,
      ...head,
      "## Recommendation — DO NOT ADOPT (replay untrustworthy)",
      "",
      `The identity check FAILED (${incumbent.identityMismatches.length} calls whose logged order the`,
      "incumbent replay could not reproduce). Per §E2 the replay model is wrong and **no variant score is",
      "trustworthy**. Do not act on any boost score from this round; investigate the replay/label join",
      "(a drifted corpus or a torn log) before re-running.",
      "",
      ...bindingBlock,
      ...gate,
      ...limits,
    ].join("\n");
  }

  // ── Branch 2: no segment clears the sample gate → honest insufficient-sample report. ──
  if (!picked.sufficient) {
    return [
      ...fm,
      ...head,
      "## Recommendation — INSUFFICIENT SAMPLE",
      "",
      ...(staleInstall
        ? staleNote
        : [
            "No segment cleared the sample gate (labeled calls carrying ≥1 non-vetoed classified echo, per",
            "segment). This is a valid, honest round output — the boost variants are **not** scored on noise.",
            "Accumulate more labeled recall calls (echoed hits/misses) and re-run this round. The identity",
            "check passed, so the replay model itself is sound; only the sample is thin.",
            "",
          ]),
      ...bindingBlock,
      ...gate,
      ...limits,
    ].join("\n");
  }

  // ── Branch 3: scored proposal over the picked (sufficient) segment. ──
  const name = picked.name;
  const base = seg(incumbent, name)!;
  const rows = reports
    .slice()
    .sort((a, b) => a.variant.boostWeight - b.variant.boostWeight)
    .map((r) => {
      const s = seg(r, name)!;
      const dMRR = s.hitMRR !== null && base.hitMRRIncumbent !== null ? s.hitMRR - base.hitMRRIncumbent : null;
      const tag = r.variant.boostWeight === 1 ? " (incumbent)" : "";
      return `| ${r.variant.boostWeight}${tag} | ${s.hitsRetained} | ${s.displacedHits} | ${fmt(s.hitMRR)} | ${fmt(dMRR)} | ${s.servedItems} |`;
    });

  // A variant is a replayable IMPROVEMENT candidate iff it strictly raises hit MRR with ZERO displaced
  // hits, versus the incumbent baseline (hitMRRIncumbent is the same across reports — the boost cancels
  // in that column). Ties and any displacement fall back to the incumbent (conservative).
  const baselineMRR = base.hitMRRIncumbent;
  const candidates = reports
    .filter((r) => r.variant.boostWeight !== 1)
    .map((r) => ({ r, s: seg(r, name)! }))
    .filter(({ s }) => s.displacedHits === 0 && s.hitMRR !== null && baselineMRR !== null && s.hitMRR > baselineMRR + 1e-9)
    .sort((a, b) => (b.s.hitMRR ?? 0) - (a.s.hitMRR ?? 0));
  const best = candidates[0];

  const reco = best
    ? [
        `The replayable signal favours **boostWeight=${best.r.variant.boostWeight}**: on the ${name} segment it`,
        `retains all ${base.hits} echoed hit(s) with **zero displacement** and lifts hit MRR to`,
        `${fmt(best.s.hitMRR)} (incumbent ${fmt(baselineMRR)}). But this only measures RANKING of the`,
        "already-served pool. The actual R11 lever — would a bigger boost **surface the known misses** —",
        "is NOT offline-replayable (`missCoverage` null; a never-served miss has no logged cosine). So this",
        "is a **judgment-gated** recommendation, not an auto-adopt: the human gate should weigh the miss",
        "question and, if pursued, deploy via an **online A/B follow-up milestone**, not a blind config flip.",
      ]
    : [
        `On the ${name} segment no variant strictly beats the incumbent (boostWeight=1) on hit MRR without`,
        "displacing an existing hit. The replayable signal therefore favours **keeping the incumbent boost**.",
        "This does NOT settle the R11 lever — whether a bigger boost would surface the known misses is NOT",
        "offline-replayable (`missCoverage` null). If that question matters, it needs an online A/B",
        "follow-up milestone, not this offline round.",
      ];

  return [
    ...fm,
    ...head,
    `## Variant scores (segment: ${name})`,
    "",
    "| boostWeight | hitsRetained | displacedHits | hitMRR | Δ MRR vs incumbent | servedItems |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    ...bindingBlock,
    ...gate,
    ...limits,
    "## Recommendation",
    "",
    ...reco,
  ].join("\n");
}

// ── IO wrapper (read-only inputs: E1 artifact + read-only corpus snapshot; renders the doc to stdout) ──
// This does NOT write the repo file — the worker/human places the rendered doc under docs/proposals/ so
// the repo write stays a deliberate, reviewed act (propose-only; the script never mutates the repo).

function incumbentFrom(config: { minScore: number }): ReplayVariant {
  return { boostWeight: 1, topK: 5, minScore: config.minScore, embeddingSource: "body" };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const artifactPath = join(config.dataDir, "recall-labels.json");
  const artifact: LabelArtifact = JSON.parse(await readFile(artifactPath, "utf8"));

  const { MemoryStore } = await import("./store.js");
  const store = new MemoryStore(config);
  const corpus: Corpus = new Map();
  for (const m of (await store.list()).filter((x) => x.state === "promoted")) {
    corpus.set(m.id, { importance: m.importance, usefulness: m.usefulness, archiveCandidate: m.archiveCandidate });
  }

  const incumbent = incumbentFrom(config);
  const variants: ReplayVariant[] = [incumbent, ...BOOST_SWEEP.map((w) => ({ ...incumbent, boostWeight: w }))];
  const reports = variants.map((variant) => runReplay({ artifact, corpus, variant, incumbent }));
  const generatedAt = typeof (artifact as { generatedAt?: string }).generatedAt === "string"
    ? (artifact as { generatedAt?: string }).generatedAt
    : undefined;
  process.stdout.write(buildProposalDoc({ reports, generatedAt, binding: artifact.binding }));
  process.stdout.write("\n");
  if (!reports.every((r) => r.identityOk)) process.exitCode = 2; // signal untrustworthy round to a caller.
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`propose: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
}
