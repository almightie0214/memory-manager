# Project-Wide Improvement Review

> Scope: `README.md`, `AGENTS.md`, `docs/` excluding relay-owned `docs/handoff/*`, `src/`, `hooks/`, `scripts/`, `package.json`.
> Verification: `npm run build`, `npm run typecheck`, `npm run verify` all passed on 2026-06-30.
> Recheck: findings below were revalidated against current `src/`, `scripts/`, `README.md`, and `hooks/README.md` on 2026-06-30; only stale items were removed or narrowed.

## Priority 1

### Make `finish_task` close the intended active session

- Area: correctness, operability
- Pointer: `src/store.ts:144`
- Issue: `finishTask` only finds an active session by exact `task` text when `sessionId` is omitted. Hook-driven `Stop` events often pass summarized or payload-derived text, so they can leave the real active session open while still writing an outcome memory.
- Small fix: when `sessionId` is absent, match the newest active session for the same `project` and `harness` before falling back to exact task text. Add one lifecycle regression check in `scripts/verify.mjs`.

### Create the data directory before appending sessions

- Area: correctness, safety
- Pointer: `src/store.ts:244`
- Issue: `remember` creates `config.dataDir`, but `startTask` reaches `appendSession` directly. A fresh data dir can make `start_task` fail before any memory exists.
- Small fix: add `await mkdir(this.config.dataDir, { recursive: true })` in `appendSession`, matching `remember`/`rewriteSessions`. Add a minimal verify check with a fresh temp dir and `start_task` as the first call.

### Validate `SELF_IMPROVE_HOOK_MODE`

- Area: safety, operability
- Pointer: `src/config.ts:32`, `src/hook.ts:28`
- Issue: `SELF_IMPROVE_HOOK_MODE=smrat` is accepted by type assertion at runtime and silently behaves like raw/off because `hook.ts` only checks `!== "smart"`.
- Small fix: parse the env value against `off | raw | smart`; throw a clear config error or default with a warning. Add a tiny config unit check or verify sub-step.

## Priority 2

### Do not install relay-owned handoff docs into the plugin bundle

- Area: safety, docs drift
- Pointer: `scripts/install-codex-plugin.mjs:32`, `AGENTS.md:36`
- Issue: the installer copies the entire `docs` directory, including `docs/handoff/*`, even though the worker contract says handoff files are relay-owned and should not be read or written by sessions.
- Small fix: copy only durable docs needed by the plugin (`docs/agent-policy.md`, `docs/knowledge/README.md`, `docs/decisions/README.md`) or explicitly exclude `docs/handoff`.

### Split `npm run verify` into offline and integration gates

- Area: test gaps, operability
- Pointer: `package.json:9`, `scripts/verify.mjs:21`
- Issue: the only full verification path still requires the Ollama embedding endpoint. That is good for integration, but too heavy as the only confidence gate for pure store/config/text changes.
- Small fix: add `verify:offline` for build plus deterministic store/config/graph/text checks that avoid network calls; keep current `verify` as integration.

## Priority 3

### Reduce broad MCP tool surface in docs or tests

- Area: simplicity, docs drift
- Pointer: `README.md:115`, `src/index.ts:94`, `scripts/verify.mjs:33`
- Issue: README advertises more tools than `scripts/verify.mjs` checks. This makes it easy for compatibility helpers such as `record_failure`, `self_reflect`, and `list_recent_failures`, plus advertised export/stat tools, to drift.
- Small fix: add the README-advertised tools to the exposed-tool verification list and keep one smoke check for a compatibility helper.

### Avoid rewriting whole JSONL files for append

- Area: simplicity, operability
- Pointer: `src/store.ts:234`
- Issue: `appendMemory` and `appendSession` read, reverse, and rewrite existing JSONL to append one item. This is simple but increases I/O and corruption blast radius as files grow.
- Small fix: use `appendFile` for append paths; keep rewrite only for real rewrites.

### Document hook event payload assumptions

- Area: docs drift, operability
- Pointer: `hooks/README.md:1`, `src/hook.ts:43`
- Issue: hook parsing accepts many possible key names (`project`, `repo`, `workspace`, `cwd`, etc.), but the docs only show command invocation. Future harness integrations have to infer payload expectations from code.
- Small fix: add a short payload examples section to `hooks/README.md`.

## Not Findings

- `AGENTS.md`, `docs/knowledge/README.md`, and `docs/decisions/README.md` are valid UTF-8. Any mojibake seen through plain `Get-Content -Raw` was terminal encoding behavior, not file corruption.
- Current integration verification passed, so the review does not claim existing mainline breakage.
- `src/hook.ts` no longer contains durable prompt classification logic. `UserPromptSubmit` starts a session, and durable memories still require explicit `remember` or failure/outcome paths, so the old classifier-regression finding is stale.
