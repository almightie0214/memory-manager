# R11 — Repo Knowledge Recall (project corpus as a second recall source)

> Origin: auto-relay keeps its canonical lessons in `docs/knowledge/*.md` (M9 convention:
> one-line `summary` frontmatter per file). That corpus is now 184 docs; the relay injects the
> **full** summary menu every session and leaves relevance selection to the worker's eyeball
> scan. MM already has exactly the capability this needs — Ollama embeddings + cosine + Q1
> relevance-first ranking — but its recall corpus is only its own derived memories; the repo's
> curated knowledge is invisible to it. R11 points MM's semantic recall at the repo corpus
> while keeping the repo the source of truth. Counterpart contract on the relay side:
> auto-relay `docs/design/M100-KNOWLEDGE-RANKED-RECALL.md` (worker reads the new section;
> zero relay code).

## Design decisions

- **The repo is the source of truth; MM keeps only an embedding cache.** Knowledge hits are
  served as pointers (repo-relative path + summary line); the worker reads the file. MM never
  ingests doc bodies into memories and never writes to the repo. Deleted/renamed docs fall out
  of the index on the next scan.
- **Summary-line embedding in v1.** The M9 convention already forces a one-line summary per
  doc — embed that. It matches the menu's granularity and costs one small embed per doc. Body
  embedding is a quality upgrade with a clear trigger: ranking misses that summaries cannot
  explain.
- **Warm-up rides the hook path under ONE shared deadline, persisted per embed.** Order is
  pinned: **serve first** (rank against whatever is already indexed), **then index** — the
  pointer never waits on new embeds; this call's embeds serve the next call (stale-but-fast).
  The budget is a single wall-clock deadline measured from hook start (the existing 3s recall
  budget) — **not a fresh clock started at indexing**: before each embed the loop checks
  `remaining = min(SELF_IMPROVE_KNOWLEDGE_EMBED_MS, deadline − elapsed)`, and the **in-flight
  embed itself is raced against that remainder and abandoned on overrun** — `embedText`'s own
  default timeout is 15s and interactive harnesses have no relay-style kill, so an unbounded
  in-flight embed (cold model load) would block a user's turn, violating P3 ("never block a
  turn"). Abandonment is safe because the index is **persisted after every single embed**:
  relay waits for **process exit** (not stdout) and kills at 8s, and the hook's final
  `process.exit(0)` kills in-flight work, so a batch-persist-at-end would lose all progress on
  every over-budget call — per-embed persist banks progress and warm-up converges across
  sessions. Fail-open, no daemon, no new CLI. (Drain-side indexing was considered and
  rejected: relay-only machines may drain rarely; `UserPromptSubmit` is the path that runs
  most often — via relay's recall subprocess on claude/local providers, and via the
  in-session plugin hooks on codex, see the project-identity decision below.)
- **The index is multi-writer state: every read-modify-write goes under the store's
  cross-process lock, with atomic write-rename.** The real writer topology — relay's own
  recall subprocesses are **serial** (the driver collects wave recalls sequentially before
  spawning worker threads), so the concurrency is: a hook process persisting embeds vs the
  MCP server's drain incrementing useCount/missCount, and hooks of unrelated sessions on the
  same repo. An unlocked whole-file rewrite lets a stale snapshot clobber the other writer's
  just-banked entries or counter increments — counters do not regenerate, and they are the
  evidence gate this design exists to produce. So each persist/increment is a
  read-modify-write under `withLock` (the same mkdir lock every other cross-process store
  mutation uses) with atomic replace; embed calls themselves stay **outside** the lock (the
  existing "LLM calls stay outside the lock" discipline — lock per persist, not across the
  loop).
- **Project identity = the main checkout's repo root, derived from `.git` without a
  subprocess.** Raw-cwd keying fails three ways: basename keying (`projectFromCwd`) collides
  same-named repos into one index (perpetual content-hash thrash + cross-repo serving); raw
  absolute-cwd keying fragments the index across relay worktrees (`.relay/worktrees/<task>`
  contains its own `docs/knowledge` checkout, so in-session harness hooks would build
  per-worktree duplicate indexes and orphan them on wave cleanup); and on codex machines
  relay skips its recall subprocess entirely (`inject_recall = false`), so the in-session
  hook with cwd = worktree is the **only** indexing trigger there. Resolution: read `.git`
  at cwd — a directory ⇒ cwd is a main checkout root (key = that absolute path, normalized
  separators/case); a file (`gitdir: <main>/.git/worktrees/<x>`) ⇒ resolve to the main
  checkout root, converging all worktree writes onto the one real index (and incidentally
  warming it on codex machines). No `.git` or unresolvable ⇒ skip indexing, fail-open.
- **Separate quota, separate section.** Knowledge hits do not compete with personal memories
  in one top-k: scores across corpora are not calibrated, and a fat knowledge corpus would
  starve personal lessons (or vice versa). The context file gets its own `## Repo Knowledge`
  section with its own limit.
- **Ids flow through the existing echo channel; credit is observability-first.** Knowledge
  hits join the manifest as `kn:<repo-relative-path>` ids. Echo intersection records per-doc
  use counts in the index cache — no relevance boost in v1 (no feedback loop before there is
  data); boosting is a later trigger.
- **The echo file also accepts unserved `kn:` paths — that is the miss channel.** Hit data
  alone is survivorship-biased: it can only see what ranking served, never what the worker
  needed but had to find via the full menu or its own digging. Classifying echo entries as
  manifest ∩ echo = **hit** (useCount) vs echo − manifest = **miss** (missCount) is what makes
  top-k coverage measurable — sustained miss ≈ 0 is the evidence gate for the relay side ever
  demoting its always-on M9 menu, and frequent misses point at summary-rewrite candidates.

## Requirements

### K1. Per-project knowledge index

- On hook `UserPromptSubmit`: resolve the project key per the project-identity decision
  (main checkout root via `.git`; unresolvable ⇒ skip). If `<root>/docs/knowledge/*.md`
  exists, maintain a per-project index under the data dir, keyed by that root
  (path/content-hash/summary/embedding/embedModel+dim/useCount/missCount per doc).
- The scan itself is stat/hash only (cheap, in-budget). New or changed files are embedded
  under the **shared deadline** (`remaining = min(SELF_IMPROVE_KNOWLEDGE_EMBED_MS, deadline −
  elapsed-since-hook-start)`, default 2000ms; checked **before** each embed AND raced against
  the in-flight embed, which is abandoned on overrun) with an optional count backstop; the
  remainder waits for the next call. Indexing runs **after serving** (never delays the
  pointer). **Each completed embed persists its index entry immediately, as a lock-guarded
  atomic read-modify-write** (`withLock` + write-rename; embeds outside the lock) — the
  hook's `process.exit(0)` and relay's 8s exit-kill mean a batch-persist-at-end would lose
  all progress on every over-budget call, and an unlocked rewrite would clobber the drain's
  concurrent counter increments. Deleted files drop out of the index.
- Summary extraction mirrors M9: `summary` frontmatter, `# ` heading as fallback; files with
  neither are skipped, not errors. Embeddings from a different embedModel/dim are re-embedded
  (same rule as memory search).

### K2. Recall serving

- **Injection trigger is (memory hits ∪ knowledge hits) non-empty.** Today's hook early-returns
  when memory search yields zero results (`hook.ts` — no context file is written at all); with
  R11 the context file must be written whenever **either** corpus has hits. Memory 0 +
  knowledge N is not an edge case — a relay-only machine accumulates few personal memories, so
  it is R11's primary serving mode.
- After the existing memory recall, rank indexed knowledge summaries against the **same query
  embedding** (one embed call serves both corpora); take top-k (default 5, same `minScore`
  config) into a `## Repo Knowledge` section of the R7 context file:
  `- <repo-relative-path> — <summary>` lines, with `kn:` ids joining the existing
  `## Recalled Memory IDs` manifest and the `MemoryInjection` event's injected-id set.
- The section framing states these are repo docs — read the file before relying on the
  summary.
- Zero hits, missing dir, or a fully cold index → section omitted; memory recall output is
  byte-identical to today.

### K3. Echo and observability (hit + miss)

- `kn:` ids participate in the Usage Echo instructions (worker-facing format is already
  MM-owned). The instruction text additionally invites the worker to append the
  `kn:<repo-relative-path>` of any `docs/knowledge/` doc it **actually consulted but was not
  served** this session.
- Drain's echo consumption classifies `kn:` entries against the `MemoryInjection` evidence
  set: manifest ∩ echo → increment that doc's **useCount** (hit); echo − manifest → increment
  that doc's **missCount** (worker needed it, ranking failed to serve it). **Increments
  target the index keyed by the `MemoryInjection` event's `cwd`** (resolved through the same
  project-identity rule) — never "whichever index contains the path" — and are lock-guarded
  read-modify-writes like every other index mutation (a hook persisting an embed must not
  erase a count, nor vice versa). **Paths are normalized before classification**
  (backslashes → `/`, leading `./` stripped, and any path containing a `docs/knowledge/`
  segment collapses to that repo-relative suffix) — Windows workers echo `\`-separated paths,
  and a worktree worker may echo an **absolute** path (`.../worktrees/<task>/docs/knowledge/
  x.md`); without the suffix collapse both would be silently dropped, starving the miss
  metric M100 declares its only demotion evidence. The Usage Echo instruction states the
  expected form explicitly: `kn:docs/knowledge/<file>.md`, repo-relative. Paths that resolve
  to no indexed doc after normalization are ignored fail-open. Knowledge entries are **not** memories, so `markSuccessfulUse` and
  promotion state are untouched either way.
- **The R7 E3 error veto also discards `kn:` classifications — deliberately.** A failed
  session's echo is low-trust (interrupted, possibly confused state), so the veto stays
  uniform across memory credit and knowledge hit/miss in v1. Counter-argument acknowledged
  (a miss from a failed session is still a demand signal); revisit with data if miss volume
  looks starved.
- Recall logging (R8 style) records knowledge hits + scores alongside memory hits, including
  zero-hit calls (dead-recall rate stays measurable per corpus); miss classifications are
  logged too, so coverage (hit vs miss over time) is derivable from the log alone.

### V. Verification

- offline: index build and refresh on content-hash change; **project-key resolution** — `.git`
  directory and `gitdir:`-file (worktree) cwds resolve to the same key, no/unresolvable `.git`
  skips indexing; budget is the **shared deadline** (a slow pre-index phase shrinks the embed
  window — never a fresh 2s clock) and the in-flight embed is abandoned on overrun with prior
  entries banked (per-embed persist), leftovers converging across calls **including a call
  killed mid-loop**; **persist and counter increment are lock-guarded atomic RMW** — an embed
  persist interleaved with a counter increment loses neither (both survive), and a kill
  mid-write never leaves a torn index; summary/heading fallback and skip; top-k ranking with
  minScore; section rendering + manifest ids; **memory 0 + knowledge N still writes the
  context file and pointer** (union trigger); missing dir → no section and unchanged
  memory-recall bytes; echo classification — manifest ∩ echo increments useCount, unserved
  `kn:` entries increment missCount (never useCount), increments land on the index named by
  the injection event's cwd, `\`/`./` path variants **and an absolute worktree path containing
  `docs/knowledge/`** normalize to the same doc, unresolvable paths are ignored, and memory
  credit is untouched in every case.
- integration: live smoke on the auto-relay repo (184 docs) — first calls warm within the
  shared deadline (total hook wall time bounded); a warmed call serves ranked pointers.

## Scope boundaries

- No repo writes; no doc-body ingestion into memories; no Obsidian/Graphify export of
  knowledge docs. Graph expansion over knowledge docs is a future trigger, not v1.
- No relevance boost from useCount in v1.
- Corpus convention is fixed to `docs/knowledge/*.md` + summary frontmatter (the M9
  convention) — no per-repo config surface until a second convention actually exists.
- No index GC in v1: index count is bounded by real repos on the machine (worktree cwds
  converge onto the main-checkout key, so waves never mint new indexes); deleting a repo
  strands one small index file. Revisit only if that ever matters.

## Acceptance

- On a repo with `docs/knowledge/`, a warmed hook call's context file contains a
  `## Repo Knowledge` section with ≤5 ranked pointers whose ids appear in the manifest and
  the `MemoryInjection` event; on a repo without the dir, behavior is byte-identical to today.
- A machine with **zero personal memories** still gets the pointer + context file when
  knowledge hits exist (union injection trigger).
- A hook call's **total wall time** is bounded by the single shared deadline measured from
  hook start (serving is never delayed by indexing; the in-flight embed is raced and
  abandoned), and a call killed by the caller (relay kills at 8s process-exit wait) loses at
  most the one in-flight embed — banked entries survive; every failure path fails open.
- A hook persisting an embed concurrently with the drain incrementing counts loses neither
  write (lock-guarded RMW, atomic replace); a worktree-cwd hook and a repo-root hook write
  the **same** index (project-identity resolution).
- An echoed `kn:` id that was in the manifest raises that doc's useCount; an echoed `kn:` path
  that was not served raises its missCount; neither touches memory credit.
- `verify` and `verify:offline` green with the new cases.
