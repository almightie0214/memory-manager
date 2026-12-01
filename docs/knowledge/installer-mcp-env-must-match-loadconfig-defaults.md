---
summary: Installer env baked into .mcp.json reaches the MCP server but NOT hooks (they carry no env), so any baked default that diverges from loadConfig()'s default splits server and hook onto different stores.
tags: [installer, config, hooks, split-brain]
---

> 출처: R7-T04 — installer store split-brain fix. `scripts/install-codex-plugin.mjs`, `src/config.ts` `loadConfig`.

`install-codex-plugin.mjs` bakes an `env` map into `.mcp.json`, but **that env only reaches the
MCP server process** — the hook commands (`writeHooksConfig`) carry no env at all. Hooks resolve
their config from ambient env + `loadConfig()` defaults.

Consequence: for every var, the installer's baked default must **match `loadConfig()`'s default**,
or the server and the hook silently resolve to different values. `OLLAMA_HOST` etc. are safe because
their baked defaults equal the `loadConfig()` defaults. `MEMORY_MANAGER_DATA_DIR` was the lone
offender — it baked `<pluginDir>/data` while `loadConfig()` defaults to
`~/.self-improvement-memory-mcp`. Result: the MCP server (drain/memory) and the hook
(events/recall) wrote to **different stores**, so drain never saw the hook's events and the whole
pipeline died silently.

Fix: don't bake an installer-only default for a var the hook can't see — pass only an explicit user
override through, and let absence converge both sides on the shared `loadConfig()` default. General
rule when adding an installer env var: either its baked default equals `loadConfig()`'s default, or
you must also carry it into the hook command — otherwise you reintroduce split-brain.

Verification lives in `verify:offline` ("installer keeps MCP server and hook on one store"): it
imports the installer's extracted `resolveInstallEnv()` and asserts server-env and hook-env resolve
to the same `loadConfig().dataDir` (default case, pure path resolution — no home-store writes), plus
a tmp-dir append→observe smoke for the override case.

## A5-T03 addendum — "matching baked default" only covers the *absent* case

The "`OLLAMA_HOST` etc. are safe because their baked defaults equal `loadConfig()`'s" claim above is
true only when the var is **absent** at install time. If the operator sets `OLLAMA_HOST` (or any
baked-default var) to a *non-default* value only for the install run, that override is baked into
`.mcp.json` (server sees it) but the env-less hook still resolves the default — the same split, now
on config instead of the store. There is no portable way to bake env into codex's hook command
(`command`/`commandWindows` forms), so A5-T03's durable answer is a **loud parity warning**:
`hookSplitRiskVars(processEnv)` returns every var whose `resolveInstallEnv(processEnv)` value differs
from `resolveInstallEnv({})`'s clean default, and `warnHookEnvParity` tells the operator those must
be a *persistent* user env (not a one-shot `VAR=... npm run install`) or the hook splits.

Second trap: a plan that says "pass through the **N** tuning vars" is a completeness hazard — cross-
check against the *actual* `loadConfig()` consumption list, not the count. The A5-T03 plan named 7
(`SELF_IMPROVE_MIN_SCORE/_EVENT_LOG_CAP/_ECHO_TTL_MS/_EXTRACT_CTX/_DRAIN_BUDGET/_KNOWLEDGE_EMBED_MS/_REPO_MEMORY_FOLDER`)
but `SELF_IMPROVE_KNOWLEDGE_MIN_SCORE` (added later by A4-T08) is an 8th `loadConfig` var in the same
bug class; passing through only the enumerated 7 would leave it split. Pass through every var
`loadConfig()` reads.
