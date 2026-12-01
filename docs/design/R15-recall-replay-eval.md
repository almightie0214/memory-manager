# R15 — recall ranking replay eval + human-gated improvement proposals (Tier 1)

> Origin: the meta-harness premise (Meta-Harness: End-to-End Optimization of Model Harnesses,
> arXiv 2603.28052 — system performance lives in the harness: what to store, recall, and
> present) applied to MM's half of the auto-relay harness. R11-T03 deliberately shipped
> observation-only counters ("no relevance boost before data" — no feedback loop before there
> is data). The data now exists: auto-relay M129's measurement (2026-07-06, ~1.5 days:
> 227 RK-injected sessions, 92 `kn:` echo lines = 36 hits / 51 true ranking misses / 5
> no-section misses), and M129 explicitly assigns the topic-rankable miss cluster to "ranking
> improvement (MM's job)". R15 is that consumer: an **offline replay eval** over the recall
> data MM already logs, producing **scored, human-gated improvement proposals** — plus the
> **label export** that auto-relay M139 (the AR-side sibling milestone,
> `<workspace>/auto-relay` `docs/design/M139-META-HARNESS-TIER1.md`) consumes. Deploying any
> winning variant is a follow-up milestone after the human gate — never this one.

## Design decisions

- **Offline only; the serving path is untouchable.** The eval runs as a script (queue-seeded
  task or manual), never in the hook. P3 ("never block a turn") is MM's analog of relay's
  advance-invariant. No daemon and no auto-trigger in v1 — MM's queue is relay-driven; a human
  (or a routed proposal from AR's meta session) seeds an eval round when labels have
  accumulated.
- **Labels already exist; R15 only joins and replays them.** Inputs: R8-style recall logs
  (per-call served candidates + scores, incl. zero-hit calls), K3 hit/miss classifications
  (useCount/missCount), drain outcomes (E3 error veto applied). No new collection channels.
- **Label semantics changed at auto-relay M129**: statically-pinned contract-triggered docs no
  longer echo as miss. The eval segments pre/post-M129 (or uses post-only) so the miss signal
  is not polluted by reads that arrived via the static channel.
- **Epistemic limits are pinned in every report**: (a) personal memories have **no miss
  channel** — a worker cannot self-discover an unshown memory — so their labels are hit-only
  (precision-only, pure survivorship); `kn:` docs have hit+miss. (b) Replay is **off-policy**:
  it can score *selection* variants over the logged candidate pool; *method-level* changes
  (new features, representations, pipeline structure) get no honest replay score and are
  emitted as judgment-only proposals for the human gate. (c) Capture/extraction quality is a
  **lagged signal** (visible only through future recalls) — out of replay's reach (Tier 2).
- **Sample gate**: a round first computes effective sample size (labeled sessions × echo
  coverage, per segment); "insufficient data" is a valid, honest round output — no confident
  noise.
- **First scored target = the lever R11 deferred: usefulness boost.** Replay boost-on/off ×
  weight over logged queries: would the variant have served the known misses (M129's table —
  e.g., undeclared-exit0-retry ×4, watcher-trip ×3) **without displacing existing hits**, at
  what token budget. Secondary scored targets: top-k, minScore, summary-vs-body embedding
  (R11's named upgrade trigger: "ranking misses that summaries cannot explain").
- **Proposals are propose-only.** A round's output is a report/proposal doc with scores and
  pinned limits; adoption goes through MM's normal pipeline (direct build tasks, human-gated).
  The eval never auto-applies config, and never edits its own eval code as part of a round
  (the optimizer is outside its own search space). Proposal files follow the shared convention
  pinned in auto-relay M139 §Scope 2 (`docs/proposals/<date>-*.md` + frontmatter
  `status: pending` → human flips to `adopted`/`rejected`) so auto-relay M140's sidebar badge
  surfaces MM proposals too.
- **Label export is a first-class deliverable** (M139 dependency): one machine-readable
  artifact joining, per recall call: nonce, served ids + ranks + scores, echoed ids classified
  hit/miss, session outcome. Format is MM-owned (documented in the artifact itself); consumers
  (AR meta session) read it read-only. Absence degrades consumers fail-open (M139 falls back
  to runlog-only diagnosis).

## Requirements

### E1. Label export

- A script produces the joined label artifact from existing logs/index/drain data into the
  data dir (machine-readable; format MM-owned, self-documented). E3 veto applied; path
  normalization as in K3; no repo writes; fail-open on partial/corrupt inputs (skip + note,
  never crash).
- Durable echo signal (R18-T08, design plan §P9/§T8): drain appends a classification record
  (stable `id`, `nonce`, `sessionId`, `cwd`, `servedIds`, `echoedIds`, `hits`, `misses`,
  `outcome`, `recordedAt`) to `usage-labels.jsonl` BEFORE it deletes a consumed echo/context
  pair — including the E3 veto path — so this export no longer starves after a normal drain.
  The exporter prefers durable records, falls back to surviving echo files for nonces without
  one, and dedups by record id then nonce (a crash between label append and echo delete only
  re-appends, never double-counts). The live file is compacted to the newest `eventLogCap`
  records alongside `candidate-errors.jsonl`.

### E2. Replay eval harness

- Given a variant config (boost weight, top-k, minScore, embedding source), replay logged
  recall calls against the indexed corpus and produce a score report: served-hit ranking
  quality, miss coverage (would-have-served), token budget, segmented pre/post-M129, with the
  sample gate and epistemic-limit notes. **Identity check**: replaying the incumbent config
  reproduces the logged rankings (sanity pin — if this fails, the replay model is wrong and
  no variant score is trustworthy).

### E3. First proposal round: usefulness boost

- Run E2 over boost variants; emit a human-gateable proposal doc (scores, limits,
  recommendation) or an honest "insufficient sample" report. The human gate decides;
  deployment is a separate follow-up milestone.

### V. Verification

- Offline fixtures over synthetic logs: E1 join correctness (hit/miss/outcome/veto,
  normalization), E2 identity check + variant scoring + segmentation + sample gate, E3 report
  shape. Hook/serving path byte-identical (no serving changes anywhere in this milestone).
  `verify` and `verify:offline` green.

## Scope boundaries

- No serving/hook changes (boost deployment = follow-up milestone after gate approval).
- No auto-trigger/daemon; no Tier 2 auto-fitness (calibration is a later milestone, per M139
  §Tier2-forward); no capture/extraction tuning; no new collection channels.
- No cross-repo writes: AR-side consumption contracts live in auto-relay M139.

## Acceptance

- E1 artifact exists and is consumable read-only by an external reader (AR meta session).
- E2 identity check passes on the incumbent config; a variant run produces a scored report
  with segmentation, sample gate, and pinned limits.
- E3 produces a human-gateable proposal doc or an honest insufficient-sample report.
- Hook/serving behavior byte-identical; `verify` + `verify:offline` green.
