#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";

const pluginName = "self-improvement-memory";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const installRoot = resolve(homedir(), "plugins");
const pluginDir = join(installRoot, pluginName);
const marketplacePath = resolve(homedir(), ".agents", "plugins", "marketplace.json");

// The installer bakes env into `.mcp.json` for the MCP server, but the hook command carries NO env,
// so the hook resolves config from the ambient env / `loadConfig()` defaults. Every default here
// must therefore MATCH `loadConfig()`'s default, or the server and hook diverge onto different
// stores. MEMORY_MANAGER_DATA_DIR must NOT carry an installer-only default (a plugin-local dir the
// hook can't see) — only an explicit user override is propagated; absence lets both sides converge
// on `loadConfig()`'s `~/.self-improvement-memory-mcp` default. (R7-T04)
export function resolveInstallEnv(processEnv = process.env) {
  return {
    OLLAMA_HOST: processEnv.OLLAMA_HOST ?? "http://localhost:11434",
    OLLAMA_EMBED_MODEL: processEnv.OLLAMA_EMBED_MODEL ?? "nomic-embed-text",
    // Extraction model. loadConfig resolves OLLAMA_EXTRACT_MODEL, then OLLAMA_MODEL, then "qwen3:8b";
    // mirror that here and bake the SAME default so the env-less hook and the MCP server never diverge
    // (R7-T04). Baking it also lets writeMcpConfig ship it to the server (previously only the embed
    // model was passed through, so a non-default extract model silently fell back to the default).
    OLLAMA_EXTRACT_MODEL: processEnv.OLLAMA_EXTRACT_MODEL ?? processEnv.OLLAMA_MODEL ?? "qwen3:8b",
    MEMORY_MANAGER_DATA_DIR: processEnv.MEMORY_MANAGER_DATA_DIR,
    SELF_IMPROVE_OBSIDIAN_VAULT: processEnv.SELF_IMPROVE_OBSIDIAN_VAULT,
    SELF_IMPROVE_OBSIDIAN_FOLDER: processEnv.SELF_IMPROVE_OBSIDIAN_FOLDER ?? "Self Improvement/Failures",
    GRAPHIFY_DIR: processEnv.GRAPHIFY_DIR,
    SELF_IMPROVE_HOOK_MODE: processEnv.SELF_IMPROVE_HOOK_MODE ?? "smart",
    // Newer tuning vars consumed by loadConfig(), override-only pass-through (same pattern as
    // MEMORY_MANAGER_DATA_DIR): no baked default, so absence lets both the MCP server and the env-less
    // hook converge on loadConfig()'s default. Previously dropped entirely, so an install-time override
    // never even reached the server. (KNOWLEDGE_MIN_SCORE is the A4-T08 knowledge-corpus sibling.)
    SELF_IMPROVE_MIN_SCORE: processEnv.SELF_IMPROVE_MIN_SCORE,
    SELF_IMPROVE_KNOWLEDGE_MIN_SCORE: processEnv.SELF_IMPROVE_KNOWLEDGE_MIN_SCORE,
    SELF_IMPROVE_EVENT_LOG_CAP: processEnv.SELF_IMPROVE_EVENT_LOG_CAP,
    SELF_IMPROVE_ECHO_TTL_MS: processEnv.SELF_IMPROVE_ECHO_TTL_MS,
    SELF_IMPROVE_EXTRACT_CTX: processEnv.SELF_IMPROVE_EXTRACT_CTX,
    SELF_IMPROVE_DRAIN_BUDGET: processEnv.SELF_IMPROVE_DRAIN_BUDGET,
    SELF_IMPROVE_KNOWLEDGE_EMBED_MS: processEnv.SELF_IMPROVE_KNOWLEDGE_EMBED_MS,
    SELF_IMPROVE_REPO_MEMORY_FOLDER: processEnv.SELF_IMPROVE_REPO_MEMORY_FOLDER,
    // T2: remote-Ollama opt-in, override-only pass-through. NOTE: baked env reaches only the MCP
    // server — the env-less hook stays blocked (fail-open) unless this is a persistent user env;
    // hookSplitRiskVars/warnHookEnvParity flag exactly that.
    SELF_IMPROVE_ALLOW_REMOTE_OLLAMA: processEnv.SELF_IMPROVE_ALLOW_REMOTE_OLLAMA
  };
}

// The MCP server env is baked into `.mcp.json`, but the hook command carries NO env (writeHooksConfig
// emits a bare `node hook.js` line) — so any var set to a NON-default value only at install time
// reaches the server and silently splits the hook onto loadConfig()'s default store/config. There is
// no portable way to bake env into the hook command across codex's command/commandWindows forms, so
// the durable fix is a persistent user env; this flags exactly the overrides that need one so the
// installer can warn instead of splitting silently. A var pinned to its own default is not a risk —
// the env-less hook resolves the same value — so compare against resolveInstallEnv's clean defaults.
export function hookSplitRiskVars(processEnv = process.env) {
  const defaults = resolveInstallEnv({});
  const actual = resolveInstallEnv(processEnv);
  return Object.keys(actual).filter((name) => actual[name] && actual[name] !== defaults[name]);
}

// True iff `model` is actually pullable from the given installed name list, matching Ollama's own
// resolution: a bare name (no `:`) means the `:latest` tag; a tagged name must match exactly. Kept
// pure and exported so the offline gate can pin the edge cases without dialing Ollama.
export function extractModelPresent(installedNames, model) {
  const wanted = model.includes(":") ? model : `${model}:latest`;
  return installedNames.includes(model) || installedNames.includes(wanted);
}

// A missing extraction model 404s every checkpoint extraction and poisons the pipeline into zero
// candidates; a missing EMBED model is worse — recall dies permanently and every window
// poison-advances. Surface both at install time so the operator sees them, never at 3am. One
// /api/tags round-trip covers both, via the same Ollama-faithful presence check.
async function warnIfModelsMissing(env) {
  const host = env.OLLAMA_HOST;
  const checks = [
    { model: env.OLLAMA_EXTRACT_MODEL, kind: "Extraction", impact: "Memory extraction will 404 and silently produce zero candidates." },
    { model: env.OLLAMA_EMBED_MODEL, kind: "Embedding", impact: "Recall and dedup embeddings will 404 — recall dies and every window poison-advances." }
  ];
  let installed;
  try {
    const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    installed = Array.isArray(data.models) ? data.models.map((m) => m.name) : [];
  } catch (error) {
    console.log("");
    console.log(`NOTE: Could not reach Ollama at ${host} to verify models (${error.message}).`);
    console.log(`      Ensure "${checks.map((c) => c.model).join('", "')}" are pulled before use, or memory extraction and recall break.`);
    return;
  }
  for (const { model, kind, impact } of checks) {
    if (extractModelPresent(installed, model)) continue;
    console.log("");
    console.log(`WARNING: ${kind} model "${model}" is not present in local Ollama at ${host}.`);
    console.log(`         ${impact}`);
    console.log(`         Fix: ollama pull ${model}`);
    console.log(`         Installed models: ${installed.join(", ") || "(none)"}`);
  }
}

// Warn loudly if the MCP server and the env-less hook would resolve to different config: any var
// overridden at install time is baked into `.mcp.json` but invisible to the hook unless it is a
// persistent user env. Silent config split (esp. the dataDir) is a data-integrity trap — surface it.
function warnHookEnvParity(processEnv) {
  const risky = hookSplitRiskVars(processEnv);
  if (risky.length === 0) return;
  console.log("");
  console.log("WARNING: These env overrides were baked into the MCP server config but the hook command carries NO env:");
  console.log(`         ${risky.join(", ")}`);
  console.log("         Unless each is a PERSISTENT user env (not a one-shot `VAR=... npm run install`), the hook");
  console.log("         (events/recall) will resolve to loadConfig()'s default and split from the server's store/config.");
  console.log("         Fix: export these in your shell profile / system env before running Codex.");
}

async function main() {
  const env = resolveInstallEnv(process.env);

  console.log("Building plugin...");
  runNpm(["run", "build"], root);

  console.log(`Installing to ${pluginDir}`);
  mkdirSync(installRoot, { recursive: true });

  // Stage the full install in a sibling temp dir, then atomically swap it into place. This keeps a
  // mid-install failure (cpSync / npm ci / config write / ensureGraphify) from destroying the working
  // install, and collapses the window where event-driven hooks re-fire against a half-populated
  // pluginDir down to a single rename — mirroring the store's temp+rename contract.
  const stageDir = join(installRoot, `${pluginName}.new-${process.pid}`);
  rmRetry(stageDir);
  mkdirSync(stageDir, { recursive: true });
  try {
    // The docs/ tree (queue, reviews, handoff) is build-time bookkeeping, not runtime plugin content —
    // ship only README.md alongside the code.
    for (const item of [".codex-plugin", "dist", "hooks", "README.md", "package.json", "package-lock.json"]) {
      cpSync(join(root, item), join(stageDir, item), { recursive: true });
    }

    console.log("Installing runtime dependencies...");
    runNpm(["ci", "--omit=dev"], stageDir);

    // Config files are written into stageDir but must bake the FINAL pluginDir into their paths —
    // after the swap they live at pluginDir, and the env-less hook resolves against that path.
    writeMcpConfig(stageDir, pluginDir, env);
    writeHooksConfig(stageDir, pluginDir);

    swapIntoPlace(stageDir, pluginDir);
  } catch (error) {
    rmRetry(stageDir);
    throw error;
  }

  writeMarketplace(marketplacePath, pluginName);

  // Graphify is an OPTIONAL derived mirror (graph export). A missing CLI or a failed pip/uv install
  // must not abort an otherwise-complete install — warn and move on (parity with the model warnings).
  try {
    ensureGraphify();
  } catch (error) {
    console.log("");
    console.log(`WARNING: Could not install the optional Graphify CLI (${error.message}).`);
    console.log("         The graph export mirror is skipped until you install it manually (uv tool install graphifyy).");
  }

  await warnIfModelsMissing(env);
  warnHookEnvParity(process.env);

  console.log("");
  console.log("Installed Self Improvement Memory plugin.");
  console.log(`Marketplace: ${marketplacePath}`);
  console.log(`Plugin: ${pluginDir}`);
  console.log("");
  console.log("Next:");
  console.log(`  codex plugin add ${pluginName}@personal`);
  console.log("  Restart Codex or start a new thread, then review/trust hooks with /hooks if prompted.");
}

// Run the install side effects only when invoked directly, not when imported (e.g. by the gate that
// verifies server/hook resolve to the same store).
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  });
}

function writeMcpConfig(writeDir, finalDir, values) {
  const mcpEnv = Object.fromEntries(Object.entries(values).filter(([, value]) => value));
  writeFileSync(
    join(writeDir, ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          "self-improvement-memory": {
            command: "node",
            args: [toPortablePath(join(finalDir, "dist", "index.js"))],
            env: mcpEnv,
            startup_timeout_sec: 20,
            tool_timeout_sec: 120,
            default_tools_approval_mode: "auto"
          }
        }
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
}

function writeHooksConfig(writeDir, finalDir) {
  const hookPath = toPortablePath(join(finalDir, "dist", "hook.js"));
  const command = `node "${hookPath}"`;
  const hook = (event, timeout = 60, statusMessage = undefined) => ({
    type: "command",
    command: `${command} ${event} codex`,
    commandWindows: `${command} ${event} codex`,
    timeout,
    ...(statusMessage ? { statusMessage } : {})
  });

  const config = {
    hooks: {
      SessionStart: [
        {
          matcher: "startup|resume|clear|compact",
          hooks: [hook("SessionStart", 30, "Recording session event")]
        }
      ],
      UserPromptSubmit: [{ hooks: [hook("UserPromptSubmit", 60, "Starting memory task")] }],
      PostToolUse: [{ hooks: [hook("PostToolUse", 60, "Reviewing tool outcome")] }],
      PreCompact: [
        {
          matcher: "manual|auto",
          hooks: [hook("PreCompact", 60, "Preserving memory before compaction")]
        }
      ],
      Stop: [{ hooks: [hook("Stop", 60, "Writing self-improvement memory")] }]
    }
  };

  mkdirSync(join(writeDir, "hooks"), { recursive: true });
  writeFileSync(join(writeDir, "hooks", "hooks.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
}

// Atomically replace finalDir with the fully-staged stageDir. Move any existing install aside first
// so a failed final rename can roll back to the working install rather than leave a hole. Exported so
// the offline gate can pin the swap/rollback behavior without running a real install.
export function swapIntoPlace(stageDir, finalDir) {
  let backup;
  if (existsSync(finalDir)) {
    backup = `${finalDir}.old-${process.pid}`;
    rmRetry(backup);
    renameRetry(finalDir, backup);
  }
  try {
    renameRetry(stageDir, finalDir);
  } catch (error) {
    if (backup) renameRetry(backup, finalDir); // restore the working install
    throw error;
  }
  if (backup) rmRetry(backup);
}

function rmRetry(path) {
  // maxRetries handles Windows EBUSY/EPERM/ENOTEMPTY when a hook still holds a file open.
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function renameRetry(from, to) {
  // A concurrently firing hook can briefly hold a file open, making Windows reject the rename with
  // EPERM/EACCES/EBUSY. Retry at the rename boundary (see docs/knowledge/windows-concurrent-rename-needs-retry.md);
  // never rm the target first, which would open a non-atomic missing-target window.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const transient = error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY";
      if (attempt >= 10 || !transient) throw error;
      sleepSync(100);
    }
  }
}

// Synchronous sleep — the installer is a straight-line sync script, so block via Atomics.wait.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Register the plugin in the shared marketplace.json — the LAST install step. Exported so the offline
// gate can pin corrupt-file recovery without running a real install.
export function writeMarketplace(path, name) {
  mkdirSync(dirname(path), { recursive: true });
  let marketplace = {};
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8");
    try {
      marketplace = JSON.parse(raw);
    } catch (error) {
      // A corrupt marketplace.json must not crash the installer at the very last step. Back the bad
      // file up (never silently discard user data) and regenerate a default shape below.
      const bak = `${path}.bak`;
      writeFileSync(bak, raw, "utf8");
      console.log("");
      console.log(`WARNING: ${path} is not valid JSON (${error.message}); backed it up to ${bak} and regenerated it.`);
      marketplace = {};
    }
  }

  marketplace.name = marketplace.name ?? "personal";
  marketplace.interface = marketplace.interface ?? { displayName: "Personal" };
  marketplace.plugins = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];

  const entry = {
    name,
    source: { source: "local", path: `./plugins/${name}` },
    policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
    category: "Productivity"
  };

  const index = marketplace.plugins.findIndex((plugin) => plugin.name === name);
  if (index >= 0) marketplace.plugins[index] = entry;
  else marketplace.plugins.push(entry);

  // temp+rename so a crash mid-write can't leave the marketplace itself half-written/corrupt.
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(marketplace, null, 2) + "\n", "utf8");
  renameRetry(tmp, path);
}

function toPortablePath(path) {
  return path.replaceAll("\\", "/");
}

function runNpm(args, cwd) {
  const command = process.platform === "win32" ? "cmd.exe" : "npm";
  const commandArgs = process.platform === "win32" ? ["/d", "/s", "/c", "npm.cmd", ...args] : args;
  execFileSync(command, commandArgs, { cwd, stdio: "inherit" });
}

function ensureGraphify() {
  if (commandExists("graphify")) return;

  console.log("Graphify CLI not found; installing graphifyy...");
  if (commandExists("uv")) {
    execFileSync("uv", ["tool", "install", "graphifyy"], { stdio: "inherit" });
    return;
  }

  const python = commandExists("python") ? "python" : commandExists("python3") ? "python3" : undefined;
  if (!python) throw new Error("Graphify requires Python 3.10+. Install Python or uv, then rerun this installer.");

  execFileSync(python, ["-m", "pip", "install", "--user", "graphifyy"], { stdio: "inherit" });
}

function commandExists(command) {
  try {
    execFileSync(process.platform === "win32" ? "where" : "command", process.platform === "win32" ? [command] : ["-v", command], {
      stdio: "ignore",
      shell: process.platform !== "win32"
    });
    return true;
  } catch {
    return false;
  }
}
