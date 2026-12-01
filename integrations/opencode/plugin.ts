// memory-manager lifecycle hooks in opencode plugin form.
// Mirrors claude settings.json hooks (UserPromptSubmit/PostToolUse/Stop/PreCompact/SessionStart)
// and codex hooks/hooks.json — same hook.js, same events, harness="opencode".
//
// session.created       → hook.js SessionStart  (async, fire-and-forget)
// chat.message (user)   → hook.js UserPromptSubmit (sync, injects recall pointer)
// tool.execute.after    → hook.js PostToolUse    (async, fire-and-forget)
// experimental.session.compacting → hook.js PreCompact (async, fire-and-forget)
// session.idle / dispose → hook.js Stop           (async, fire-and-forget, at most once)
//
// TEMPLATE. This is the repo-tracked source of truth for the opencode plugin, paralleling
// hooks/hooks.json (codex) and .mcp.json. It is NOT compiled by the repo's tsconfig — it depends
// on @opencode-ai/plugin (an opencode runtime type, not a repo dependency), like hooks.json is a
// JSON template artifact, not a repo build product. opencode loads it with its own toolchain.
//
// MANUAL INSTALL: copy this file to ~/.config/opencode/plugins/memory-manager.ts, then replace
// <PLUGIN_DIR> below with the absolute path to your memory-manager install (the dist/hook.js dir,
// e.g. ~/plugins/self-improvement-memory). See README > opencode Plugin Install.

import { spawn } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import type { Plugin } from "@opencode-ai/plugin";

const HOOK = "<PLUGIN_DIR>/dist/hook.js";
const HARNESS = "opencode";
const CONFIG_PATH = join(homedir(), ".config", "opencode", "memory-manager.json");

let recallEnabled = false;
try {
  const raw = readFileSync(CONFIG_PATH, "utf-8");
  const cfg = JSON.parse(raw);
  recallEnabled = cfg.recall === true;
} catch {
  // config file missing or unparseable → recall off (safe default)
}

// Q4 (design plan §T5): the single config source is the persistent ambient env — opencode launches
// both the MCP server and this plugin from it, so the hook child gets that same env EXPLICITLY.
// The whole env is passed, not an allowlist: an enumerated list rots behind loadConfig() additions
// (docs/knowledge/installer-mcp-env-must-match-loadconfig-defaults.md), full pass-through covers
// every var loadConfig() reads by construction. Do NOT put env overrides in opencode.jsonc's MCP
// block — only the server would see them (split-brain); see README > opencode Plugin Install.
const HOOK_ENV = process.env;

function fire(event: string, payload: Record<string, unknown>): void {
  try {
    const p = spawn("node", [HOOK, event, HARNESS], {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
      env: HOOK_ENV,
    });
    p.stdin.write(JSON.stringify(payload));
    p.stdin.end();
    p.on("error", () => {});
    p.unref();
  } catch {
    // fail-open — hook failure never blocks the session
  }
}

function fireWithStdout(
  event: string,
  payload: Record<string, unknown>,
  timeoutMs = 10000,
): Promise<string> {
  return new Promise((resolve) => {
    try {
      const p = spawn("node", [HOOK, event, HARNESS], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        timeout: timeoutMs,
        env: HOOK_ENV,
      });
      let stdout = "";
      p.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      const done = () => resolve(stdout.trim());
      p.on("close", done);
      p.on("error", () => resolve(""));
      p.stdin.write(JSON.stringify(payload));
      p.stdin.end();
    } catch {
      resolve("");
    }
  });
}

// Fail-open serialization: cyclic/BigInt/undefined tool payloads must never throw inside an
// opencode handler (an uncaught throw surfaces in the user's turn).
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    try {
      return String(value);
    } catch {
      return "[unserializable]";
    }
  }
}

// S3: preserve real tool args (file_path/content for non-bash tools) under the same 4000-char cap
// as tool_response, instead of the {command: args.command ?? args.cmd ?? tool} collapse.
function toolInputPreserved(args: unknown): unknown {
  if (typeof args === "string") return args.slice(0, 4000);
  const json = safeStringify(args ?? {});
  if (json.length <= 4000) {
    try {
      return JSON.parse(json);
    } catch {
      return json.slice(0, 4000);
    }
  }
  return json.slice(0, 4000);
}

let sessionStarted = false;
let stopFired = false;
let sessionId = "";

export default (async ({ directory }) => {
  return {
    event: async ({ event }) => {
      // SessionStart — mirrors claude matcher "startup|resume|clear|compact"
      if (!sessionStarted && event.type === "session.created") {
        sessionStarted = true;
        // NOT `const` — a shadow here left the module-level sessionId empty, so a dispose-Stop
        // with no chat.message in between fired with session_id: "".
        const id = (event.properties as any).info?.id;
        if (typeof id === "string" && id) sessionId = id;
        fire("SessionStart", { cwd: directory, session_id: id });
      }
      // Stop — at most once per session, when the agent finishes and becomes idle
      if (event.type === "session.idle" && !stopFired) {
        stopFired = true;
        fire("Stop", { session_id: (event.properties as any).sessionID });
      }
    },

    "chat.message": async (input, output) => {
      // Track sessionId from the most reliable source — the chat.message input.
      sessionId = input.sessionID;

      // Only fire for user messages (not assistant responses)
      if ((output.message as any).role !== "user") return;

      const text = output.parts
        .filter((p: any) => p.type === "text" && !p.ignored)
        .map((p: any) => p.text ?? "")
        .join("\n")
        .trim();
      if (!text) return;

      if (recallEnabled) {
        const recall = await fireWithStdout("UserPromptSubmit", {
          prompt: text,
          session_id: input.sessionID,
        });
        if (recall) {
          output.parts.push({
            id: `mm-recall-${Date.now()}`,
            sessionID: input.sessionID,
            messageID: input.messageID ?? "",
            type: "text",
            text: `\n${recall}\n`,
            synthetic: true,
          } as any);
        }
      } else {
        // recall off — raw event log only, no injection
        fire("UserPromptSubmit", {
          prompt: text,
          session_id: input.sessionID,
        });
      }
    },

    "tool.execute.after": async (input, _output) => {
      fire("PostToolUse", {
        tool_name: input.tool,
        tool_input: toolInputPreserved(input.args),
        tool_response:
          typeof _output.output === "string"
            ? _output.output.slice(0, 4000)
            : safeStringify(_output.output).slice(0, 4000),
        session_id: input.sessionID,
      });
    },

    "experimental.session.compacting": async (input) => {
      fire("PreCompact", { session_id: input.sessionID });
    },

    // Dispose fires when the plugin unloads — final chance to fire Stop
    dispose: async () => {
      if (!stopFired) {
        stopFired = true;
        fire("Stop", { session_id: sessionId });
      }
    },
  };
}) satisfies Plugin;