# Self Improvement Memory MCP

[![Offline gate](https://github.com/almightie0214/memory-manager/actions/workflows/offline-gate.yml/badge.svg)](https://github.com/almightie0214/memory-manager/actions/workflows/offline-gate.yml)

*Read this in [한국어](./README.ko.md).*

A **local-first MCP server** for durable agent memory and self-improvement loops. It captures work outcomes, validates learnings behind an explicit promotion gate, retrieves relevant context via **zero-dependency Hybrid RAG (BM25 + Dense Cosine RRF + MMR)**, and guards retrieval quality with a deterministic **Offline Eval Gate** in CI.

- **Explicit trust lifecycle** — New learnings enter as `candidate`, require evidence review to reach `validated`, and are recalled only after explicit `promoted` approval. Corrections are non-destructive and can only transition state downward.
- **Hybrid RAG without external vector DBs** — Combines dense cosine similarity with code- and CJK/Korean-aware BM25 via Reciprocal Rank Fusion (RRF) and bounded Maximal Marginal Relevance (MMR) diversity reranking.
- **Evidence-driven ranking (no time decay)** — Usage feedback (`usedMemoryIds` / hook echo) boosts proven memories; memories are never silently penalized merely for aging ([ADR](docs/decisions/A7-T07-ADR-no-time-decay.md)).
- **Local-first & provider-flexible** — Works with zero-config local ONNX embeddings, local Ollama (loopback-enforced by default), or OpenAI-compatible endpoints, plus optional Obsidian Markdown mirroring and Graphify graph export.
- **Modular store architecture** — `MemoryStore` acts as a thin lock-owning facade over cohesive operation modules (`retrieval`, `records`, `lifecycle`, `sessions`, `events`, `echoes`, `pipeline`, `extraction`, `attribution`, `drain`).

---

## Architecture

```text
  Agent / Harness Hooks (Codex · Claude · opencode · CLI)
           │
           ├── start_task / begin_turn ──► Hybrid Retrieval Pipeline
           │                                 1. Promoted sidecar + embeddingVersion & minScore gate
           │                                 2. BM25 (code + CJK/Korean tokenizer) + Dense Cosine
           │                                 3. Reciprocal Rank Fusion (RRF) + Usage Boost
           │                                 4. Optional MMR diversity reranking ──► Context Recall
           │
           └── remember / finish_task / hook events
                     │
                     ▼
             Durable JSONL Ledger & Lazy Drain Pipeline
             candidate ──► validated ──► promoted  (explicit human/tool gate)
                     │
                     ├──► Offline Eval & Replay (eval:retrieval · label-export · replay-eval)
                     └──► Mirrors & Views (Local Dashboard · Obsidian · Graphify JSON)
```

---

## Hybrid Retrieval & Offline Evaluation

Dense cosine retrieval is the default for strict backward compatibility. Set `SELF_IMPROVE_RETRIEVAL_MODE` to `hybrid-rrf` or `hybrid-rrf-mmr` (or pass per-call overrides to `store.search()`) to enable the zero-dependency hybrid pipeline ([ADR](docs/decisions/M0-ADR-hybrid-retrieval.md)):

1. **Eligibility & relevance gate** — Reads the promoted-only sidecar, filters by `embeddingVersion`, `embeddingDim`, caller filters, and raw cosine `>= minScore`. Lexical matches never bypass the cosine relevance gate.
2. **Lexical BM25 (`k1=1.2`, `b=0.75`)** — NFKC tokenizer preserves identifiers, file paths, and error codes, splits `camelCase` and `snake_case`, and emits CJK/Korean bigrams without platform-specific segmenters.
3. **Equal-weight RRF** — Fuses boosted dense rankings and positive lexical matches via `sum(1 / (rrfK + rank))` with deterministic ID tie-breaking.
4. **Bounded MMR reranking** — Selects diverse context via `lambda * normalizedFusedScore - (1 - lambda) * maxSelectedCosine` over a bounded candidate budget (`mmrCandidates`), eliminating near-duplicate monopolization of Top-K slots.

`SearchResult.score` remains raw cosine and `rankScore` remains `cosine × usageBoost`. Hybrid modes attach `lexicalScore`, `fusedScore`, `retrievalMode`, and (for MMR) `mmrScore`.

| Setting | Default | Purpose |
| :--- | :--- | :--- |
| `SELF_IMPROVE_RETRIEVAL_MODE` | `dense` | `dense` \| `hybrid-rrf` \| `hybrid-rrf-mmr` |
| `SELF_IMPROVE_RETRIEVAL_RRF_K` | `60` | RRF smoothing constant |
| `SELF_IMPROVE_RETRIEVAL_MMR_LAMBDA` | `0.7` | Relevance vs. diversity weight (`[0, 1]`) |
| `SELF_IMPROVE_RETRIEVAL_MMR_CANDIDATES` | `50` | Candidate pool cap for MMR reranking |

### Deterministic CI Retrieval Benchmark (`npm run eval:retrieval`)

`npm run eval:retrieval` exercises the real `MemoryStore.search()` path against a [frozen 24-document, 16-query benchmark](test/fixtures/retrieval-benchmark.json) covering exact code identifiers, semantic recall, language-only Korean/CJK queries, and duplicate clusters (at `K=3`):

| Mode | Recall@3 | MRR (Top-3) | NDCG@3 | Diversity ↑ | Redundancy ↓ |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `dense` | 0.4375 | 0.4167 | 0.3836 | 0.6667 | 0.8783 |
| `hybrid-rrf` | 0.8125 | 0.9063 | 0.8853 | 0.7500 | 0.7528 |
| `hybrid-rrf-mmr` | 0.8281 | 0.8854 | 0.8320 | 1.0000 | 0.3990 |

* **Diversity** = distinct duplicate clusters / K; **Redundancy** = mean nonnegative pairwise cosine (macro-averaged).
* Controlled synthetic vectors pin ranking regressions deterministically in CI — they validate ranking mechanics rather than real-world embedding model quality.
* For evaluating **live logged recall traffic** without touching the serving path, use the offline replay pipeline:
  ```powershell
  npm run label-export   # join logged recall events, checkpoints, and usage echoes
  npm run replay-eval    # replay logged calls under candidate ranking variants
  ```

---

## Quickstart

### Prerequisites

* **Node.js 24+**
* **Embedding provider** (optional at boot): built-in consented local ONNX embeddings (`nomic-embed-text-v1.5`), local Ollama, or any OpenAI-compatible endpoint.

### 1. Install & Build

```powershell
npm install
npm run build
```

> Restart your MCP client after rebuilding so it picks up the updated `dist/`. Configuration uses environment variables or `<data-dir>/settings.json` (`.env.example` is a reference only; nothing auto-loads `.env`).

### 2. Register as a stdio MCP Server

```json
{
  "mcpServers": {
    "self-improvement-memory": {
      "command": "node",
      "args": ["<repo>/dist/index.js"]
    }
  }
}
```

### 3. Enable Embeddings (Zero-Config Local Path)

Call `enable_local_embedding` (preview) then `enable_local_embedding({ consent: true })` from your MCP client, or run from a terminal:

```powershell
npm run setup:local-embed
```

To use local Ollama or an OpenAI-compatible endpoint instead, see [docs/OPERATIONS.md](docs/OPERATIONS.md#embedding--extraction-providers).

### 4. Inspect Pipeline & Dashboard

```powershell
npm run status      # read-only terminal status & log tail
npm run dashboard   # loopback web UI at http://127.0.0.1:4859/
```

---

## Core MCP Tools

| Category | Tools | Purpose |
| :--- | :--- | :--- |
| **Session & Recall** | `start_task`, `begin_turn`, `finish_task`, `recall`, `self_reflect` | Session lifecycle, hybrid context recall, and `usedMemoryIds` usefulness attribution |
| **Trust Lifecycle** | `remember`, `record_failure`, `validate_memory`, `promote_memory`, `deprecate_memory`, `list_candidates`, `accept_candidate` | Store learnings as `candidate`, validate evidence, explicitly promote or retire |
| **Pipeline & Inspect** | `process_pending`, `memory_stats`, `list_recent_memories`, `list_recent_failures`, `search_lessons`, `enable_local_embedding` | Drain lazy extraction queue, inspect store health, configure local embeddings |
| **Export** | `export_graphify`, `sync_graphify` | Emit Graphify JSON graph and optional repo-local Markdown notes |

---

## Verification & CI

The [`offline-gate.yml`](.github/workflows/offline-gate.yml) workflow runs on `push`, `pull_request`, and manual dispatch across **Ubuntu** and **Windows** (Node 24):

```powershell
npm run igor:check                  # pinned vendor manifest & SHA-256 verification
node scripts/check-igor-boundary.mjs # typed RPC boundary check
npm run typecheck                   # TypeScript strict typecheck
npm test                            # unit & contract tests (155 tests)
npm run verify:offline              # offline store/hook/config/eval gate (120 checks)
npm run eval:retrieval              # deterministic Hybrid RAG regression gate
npm pack --dry-run                  # distribution tarball verification
```

For full end-to-end verification against a live local Ollama daemon:

```powershell
npm run verify
```

---

## Documentation

* **[Operations & Integrations Guide](docs/OPERATIONS.md)** — `.tgz` offline packaging, Codex & opencode plugin installation, provider boundaries, hook automation contract, standalone evidence ingestion, dashboard, storage layout, Obsidian, and Graphify.
* **[Hybrid Retrieval ADR](docs/decisions/M0-ADR-hybrid-retrieval.md)** — BM25 + RRF + MMR design decisions and invariants.
* **[No Time Decay ADR](docs/decisions/A7-T07-ADR-no-time-decay.md)** — Why ranking follows usage evidence rather than wall-clock age.
* **[Hooks Reference](hooks/README.md)** — Fail-open hook runner, recall pointer files, and usefulness echo rules.

---

## License

[MIT](./LICENSE)
