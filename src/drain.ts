#!/usr/bin/env node
// R16: relay-triggered drain CLI. Drains the pending derivation pipeline to completion and prints a
// summary to stdout. Design: docs/design/R16-relay-triggered-drain.md §S1-S3.
//
// env-less: loadConfig resolves OLLAMA_EXTRACT_MODEL from ambient/persistent User env, so the CLI
// converges on the same model as the hook (no installer-baked .mcp.json split — the single source is
// persistent user env, per the installer hookSplitRiskVars warning). relay may still override via env.
//
// Shares drainAll with the MCP process_pending handler — no duplicated drain loop (§S3). drainAll is a
// thin wrapper over drainPending: no new offset/lock/rotation logic; waitForLock absorbs lock contention;
// crash-safety is delegated to the existing drain machine (§S2).
//
// Exit codes (§S1): clean drain (empty queue reached) = 0. retryable Ollama outage / lock-held = 0 —
// the next relay trigger retries, so a non-zero exit would break the relay loop for a transient state.
// fatal drain error (stopReason "error") = 1. process.exitCode (not process.exit) is used for the fatal
// case so the process exits naturally — an explicit process.exit(0) after Ollama fetch traffic can trip
// a libuv teardown assertion on Windows (Node 24), and the drain's work is already persisted before exit.
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { MemoryStore, formatDrainAllReport } from "./store.js";

async function main(): Promise<void> {
  const config = loadConfig();
  // T2: a full drain is nothing but Ollama traffic — abort with the actionable config error.
  if (config.ollamaHostError) throw new Error(config.ollamaHostError);
  const store = new MemoryStore(config);
  const summary = await store.drainAll({ waitForLock: true });
  process.stdout.write(formatDrainAllReport(summary) + "\n");
  // R16-S1: only a fatal drain error stops the relay loop. retryable outage / lock-held exit 0 so the
  // next trigger retries.
  if (summary.stopReason === "error") process.exitCode = 1;
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`drain: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
}
