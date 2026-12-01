# Operations, Integrations, and Provider Reference

Detailed installation, harness integration, provider configuration, dashboard, and storage documentation for **Self Improvement Memory MCP**.

For the project overview, architecture, Hybrid RAG benchmark, and quickstart, see [README.md](../README.md).

---

## Install from a `.tgz` package

To install without publishing to an npm registry, build a tarball from a clean checkout. `npm run dist` runs the package `prepack` build and prints the generated `.tgz` filename:

```powershell
npm install
npm run dist
```

Transfer the `.tgz` file to the target machine, then install it globally:

```powershell
npm i -g .\self-improvement-memory-mcp-<version>.tgz
```

Register the installed server as a stdio MCP server (the global npm bin directory must be on the MCP client's `PATH`; restart the client after changing its config):

```json
{
  "mcpServers": {
    "self-improvement-memory": {
      "command": "self-improvement-memory-mcp",
      "args": []
    }
  }
}
```

For optional lifecycle-hook capture, the global install also provides `self-improvement-memory-hook`. Follow [`hooks/README.md`](../hooks/README.md) to wire it into a harness. MCP-only use does not require hooks.

---

## Embedding & Extraction Providers

Provider and model settings resolve in strict precedence order: **`settings.json` > environment variables > built-in defaults**. See [`.env.example`](../.env.example) for the complete reference (note: nothing auto-loads `.env`; set variables in your MCP client config, harness config, or persistent user environment).

### Local embeddings without Ollama

A fresh installation starts without Ollama or a pre-downloaded embedding model: hooks capture raw events fail-open, and memory operations return actionable setup guidance until a provider is chosen.

1. Register the stdio MCP server in your client configuration.
2. Call `enable_local_embedding` without `consent` to inspect the model ID, approximate download size, and cache directory (no side effects).
3. Call `enable_local_embedding({ consent: true })` to download ~140 MB of quantized `nomic-ai/nomic-embed-text-v1.5` weights into `<data-dir>/models`, run a local smoke embedding, and record `embedProvider: "local"` in `<data-dir>/settings.json`.
4. From a terminal, you can instead run `npm run setup:local-embed` (interactive TTY prompt, or `-- --yes` for deliberate non-interactive setup).

The download contains model weights only; memory and prompt text never leave the machine. `npm run status` reports the effective embedding state as `unconfigured`, `local-ready`, `ollama`, or `openai`.

#### Hook latency ceiling for local embeddings

The `local` provider suits MCP servers and CLIs (long-lived processes that keep the ONNX model warm). Hooks are short-lived, fail-open processes bounded by `SELF_IMPROVE_HOOK_BUDGET_MS` (default 3s). A cold ONNX load can exceed that ceiling, in which case recall injection skips quietly while raw event capture remains unaffected. If hook recall injection is required, use a running local Ollama instance or an OpenAI-compatible endpoint.

### Local-only Ollama boundary

`OLLAMA_HOST` must resolve to a loopback address (`localhost`, `127.0.0.1`, `[::1]`). Non-loopback hosts are blocked before any outbound request unless you explicitly set `SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true` in persistent user environment variables.

### External providers (OpenAI-compatible)

Either role (`extract` or `embed`) can route to any OpenAI-compatible endpoint (OpenAI, OpenRouter, Groq, LM Studio, llama.cpp server, etc.):

```sh
SELF_IMPROVE_EXTRACT_PROVIDER=openai
SELF_IMPROVE_EMBED_PROVIDER=openai
SELF_IMPROVE_OPENAI_BASE_URL=https://api.openai.com/v1
SELF_IMPROVE_OPENAI_API_KEY=sk-...
SELF_IMPROVE_EXTRACT_MODEL=gpt-4o-mini
SELF_IMPROVE_EMBED_MODEL=text-embedding-3-small
SELF_IMPROVE_ALLOW_REMOTE_LLM=true
```

Non-loopback endpoints require `SELF_IMPROVE_ALLOW_REMOTE_LLM=true`. Loopback servers (e.g. LM Studio at `http://127.0.0.1:1234/v1`) need no remote opt-in.

> **Embedding identity note:** Switching the embedding provider or model changes `embeddingVersion`. Existing promoted memories are excluded from recall until re-embedded (see [`docs/knowledge/promoted-rows-fall-out-of-recall-after-embedding-version-bump.md`](knowledge/promoted-rows-fall-out-of-recall-after-embedding-version-bump.md)).

### Igor provider (managed subscriptions)

`extractProvider=igor` launches the pinned Node 24 bundle with `igor rpc --stdio`. `IgorClient` owns exact `igor.rpc/1` negotiation, framing, cancellation, and typed errors without CLI/JSONL coupling. Select an active Igor account ID and catalog model in Settings; missing or stale selection fails closed before prompt transmission.

---

## Harness Integrations

### Claude Desktop / Generic stdio MCP

```json
{
  "mcpServers": {
    "self-improvement-memory": {
      "command": "node",
      "args": ["<repo>/dist/index.js"],
      "env": {
        "OLLAMA_HOST": "http://localhost:11434",
        "OLLAMA_EMBED_MODEL": "nomic-embed-text",
        "MEMORY_MANAGER_DATA_DIR": "<home>/.self-improvement-memory-mcp",
        "SELF_IMPROVE_OBSIDIAN_VAULT": "C:/Users/you/Documents/ObsidianVault",
        "SELF_IMPROVE_OBSIDIAN_FOLDER": "Self Improvement/Failures"
      }
    }
  }
}
```

### Codex Plugin Install

The Codex plugin bundles MCP server configuration, lifecycle hooks, local event capture, task lifecycle tracking, and Obsidian/Graphify exports:

```powershell
node scripts/install-codex-plugin.mjs
codex plugin add self-improvement-memory@personal
codex plugin list
```

The installer builds the project into `~/plugins/self-improvement-memory`, registers `~/.agents/plugins/marketplace.json`, and installs `graphifyy` if `graphify` is missing. Restart resident Codex sessions and review/trust hooks via `/hooks`.

### opencode Plugin Install

An adapter template lives at `integrations/opencode/plugin.ts` and routes opencode lifecycle events to `dist/hook.js` with `harness="opencode"`.

1. Build once (`npm install && npm run build`).
2. Copy `integrations/opencode/plugin.ts` to `~/.config/opencode/plugins/memory-manager.ts`.
3. Replace `<PLUGIN_DIR>` with the absolute checkout path containing `dist/hook.js`.
4. Optionally enable recall injection via `~/.config/opencode/memory-manager.json` (`{"recall": true}`).
5. Register the MCP server in `~/.config/opencode/opencode.jsonc` without an inline `env` map (keep overrides in persistent user env so server and hook child processes resolve the exact same store and model):

```jsonc
{
  "mcp": {
    "self-improvement-memory": {
      "type": "local",
      "command": ["node", "<repo>/dist/index.js"]
    }
  }
}
```

---

## Automation Contract & Hooks

Connect your agent harness lifecycle to the MCP tools:

```text
On task start:
  call start_task(task, project, harness, tags)
  inject returned memories into agent context

During work:
  call remember when a durable preference, fact, decision, workflow, or tool note appears
  call validate_memory after verifying evidence
  call promote_memory only when the memory should affect future agent behavior

On task end / failure / interruption:
  call finish_task(sessionId, task, outcome, learned, nextAction, status, usedMemoryIds)
```

For harnesses with command hooks, invoke `dist/hook.js <event> <harness>` with event JSON on stdin:

```powershell
node "~/plugins/self-improvement-memory/dist/hook.js" UserPromptSubmit claude
node "~/plugins/self-improvement-memory/dist/hook.js" PostToolUse claude
node "~/plugins/self-improvement-memory/dist/hook.js" Stop claude
```

Hooks are fail-open loggers that **pull, not push**: in `smart` mode, `UserPromptSubmit` writes a recall context block to disk and prints a one-line pointer; the agent echoes used IDs back for usefulness attribution. Payloads are sanitized before persistence (long fields truncated, common secret/token shapes masked as defense in depth). See [`hooks/README.md`](../hooks/README.md).

---

## Standalone Structured Evidence Ingestion

Ingest producer-neutral, append-only JSONL files (`memory-manager.learning-evidence/v1`) without hooks or an orchestrator:

```json
{"schema":"memory-manager.learning-evidence/v1","id":"run-42/task-8","producer":"runner","occurredAt":"2026-07-27T00:00:00.000Z","project":"memory-manager","task":"verify import","summary":"retry passed","evidence":{"observations":[{"kind":"verification","text":"all checks passed"}]}}
```

```powershell
npm run evidence-ingest -- C:\path\to\evidence.jsonl
# or globally:
self-improvement-memory-ingest C:\path\to\evidence.jsonl
```

The importer validates the envelope, sanitizes the packet, deduplicates by producer-scoped `id`, and appends a project-scoped `LearningEvidence` checkpoint for lazy candidate extraction (never auto-promoting).

---

## Dashboard & Live Status

* **`npm run status`**: Read-only live CLI status showing GPU/Ollama/provider state and a merged tail of store logs (never takes locks or writes store files).
* **`npm run dashboard`**: Loopback-only web dashboard at `http://127.0.0.1:4859/` (`SELF_IMPROVE_DASHBOARD_PORT`). Displays pipeline backlog, memory counts, 24h/all-time token accounting (`llm-usage.jsonl`), and a human-review queue (**Promote** / **Reject** / **Run drain**).
* **Settings panel**: Edits `<data-dir>/settings.json` behind loopback + same-origin + JSON guards. API keys remain env-only (`SELF_IMPROVE_OPENAI_API_KEY`) and are never written to or served from `settings.json`.

---

## Storage, Corrections, Obsidian & Graphify

By default, state lives outside git repositories under `~/.self-improvement-memory-mcp/` (override with `MEMORY_MANAGER_DATA_DIR`):

```text
~/.self-improvement-memory-mcp/
├── memories.jsonl
├── memories.promoted.jsonl      # atomic promoted-only recall sidecar
├── sessions.jsonl
├── pipeline-state.json          # idempotent lazy-drain offsets
├── llm-usage.jsonl              # per-call token accounting
└── graphify/
    └── self-improvement-graph.json
```

* **Lazy, idempotent derivation**: Hooks only append raw events and checkpoints; extraction and correction scans drain automatically on `start_task` / `begin_turn` / `finish_task` or via `process_pending`.
* **Non-destructive corrections**: Original `summary`/`content` are preserved as evidence; corrections attach via `correctionNote` and can only transition state downward (`promoted → deprecated`), never upward.
* **Obsidian mirror**: Set `SELF_IMPROVE_OBSIDIAN_VAULT` to mirror memories as Markdown notes with frontmatter, tags, and wiki-links.
* **Graphify export**: `export_graphify` emits `agent-memory`, `kind`, `tag`, `project`, and `harness` nodes with `IS_KIND`, `TAGGED`, `IN_PROJECT`, and `IN_HARNESS` edges. `sync_graphify` optionally runs project-scoped Graphify sync.

---

## Example Memory Payloads

### General Memory (`remember`)

```json
{
  "title": "Verify MCP SDK types before implementing tools",
  "kind": "workflow",
  "summary": "MCP SDK APIs move over time.",
  "content": "Before coding against the SDK, inspect installed examples and d.ts files.",
  "lesson": "Local installed types are more reliable than remembered SDK shape.",
  "action": "Run a quick SDK type/example check before adding MCP tools or resources.",
  "project": "memory-manager",
  "harness": "codex",
  "tags": ["mcp", "typescript", "sdk"],
  "importance": "high"
}
```

### Failure Memory (`record_failure`)

```json
{
  "task": "Edit files from a PowerShell session",
  "symptom": "A Unix heredoc command failed in PowerShell.",
  "rootCause": "The agent assumed Bash syntax would work unchanged.",
  "failedAssumption": "The shell accepted Unix heredocs.",
  "preventionRule": "When cwd shell is PowerShell, use PowerShell-native syntax or apply_patch.",
  "verification": "Run the edited command in PowerShell.",
  "affectedFiles": ["scripts/verify.mjs"],
  "project": "memory-manager",
  "harness": "codex",
  "tags": ["windows", "powershell"],
  "severity": "medium"
}
```
