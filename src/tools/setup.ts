import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { setupLocalEmbedding } from "../local-embed-setup.js";
import type { SetupRegistrarContext } from "./registrar-context.js";

const execFileAsync = promisify(execFile);
const GRAPHIFY_TIMEOUT_MS = 60_000;
const GRAPHIFY_MAX_BUFFER = 10 * 1024 * 1024;

async function runGraphify(args: string[], cwd: string): Promise<void> {
  const win = process.platform === "win32";
  const spawnArgs = win ? args.map(quoteWinArg) : args;
  await execFileAsync("graphify", spawnArgs, {
    cwd,
    encoding: "utf8",
    timeout: GRAPHIFY_TIMEOUT_MS,
    maxBuffer: GRAPHIFY_MAX_BUFFER,
    shell: win
  });
}

function quoteWinArg(arg: string): string {
  if (!/[\s&|<>^()"]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, "").replace(/(\\+)$/, "$1$1")}"`;
}

async function ensureGraphifyProject(cwd: string): Promise<void> {
  const agentsPath = join(cwd, "AGENTS.md");
  const hasAgentsSection = existsSync(agentsPath) && readFileSync(agentsPath, "utf8").includes("## graphify");
  if (hasAgentsSection && existsSync(join(cwd, ".codex", "skills", "graphify", "SKILL.md"))) return;
  await runGraphify(["install", "--project", "--platform", "codex"], cwd);
}

export function registerSetupTools(context: SetupRegistrarContext): void {
  const { server, config } = context;

server.registerTool(
  "enable_local_embedding",
  {
    title: "Enable Local Embedding",
    description: "Explain the local embedding model download, or with consent: true download it, run a smoke embedding, and save local embedding settings. Model weights are the only download; memory and prompt data do not leave this machine.",
    inputSchema: {
      consent: z.boolean().optional().describe("Set true to explicitly consent to downloading the default local embedding model.")
    }
  },
  async ({ consent }) => {
    try {
      const result = await setupLocalEmbedding({ dataDir: config.dataDir, consent: consent === true, runtimeConfig: config });
      return { content: [{ type: "text", text: result.message }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text", text: `Local embedding setup failed; settings were not changed. ${message}` }], isError: true };
    }
  }
);

server.registerTool(
  "sync_graphify",
  {
    title: "Sync Graphify",
    description: "Run Graphify over a repo that contains .memory/agent notes, optionally targeting an Obsidian vault when the installed graphify surface supports it.",
    inputSchema: {
      repoDir: z.string().optional(),
      obsidianDir: z.string().optional(),
      outDir: z.string().optional(),
      initProject: z.boolean().optional().describe("Install project-scoped Graphify Codex files when missing. Defaults to false.")
    }
  },
  async ({ repoDir, obsidianDir, outDir, initProject }) => {
    const cwd = resolve(repoDir ?? process.cwd());
    const memoryDir = join(cwd, config.repoMemoryFolder);
    const outputDir = outDir ? resolve(outDir) : join(cwd, "graphify-out");

    if (!existsSync(memoryDir)) {
      return { content: [{ type: "text", text: `No repo memory folder found: ${memoryDir}` }] };
    }

    // A3-T11: run the sync in its own try so a later initProject install failure can't mislabel a
    // successful sync as failure. The extract fallback preserves the ORIGINAL extract error.
    let mode = "extract";
    let graphOut = outputDir;
    const ignored: string[] = [];
    try {
      const args = ["extract", cwd, "--out", outputDir];
      if (obsidianDir) args.push("--obsidian-dir", resolve(obsidianDir));
      try {
        await runGraphify(args, cwd);
      } catch (extractError: any) {
        // `graphify update` does not accept --out/--obsidian-dir, so those args are dropped here.
        try {
          await runGraphify(["update", cwd], cwd);
        } catch {
          throw extractError; // both failed: surface the original extract error, not update's.
        }
        mode = "update";
        graphOut = join(cwd, "graphify-out");
        if (outDir) ignored.push(`outDir (${outputDir})`);
        if (obsidianDir) ignored.push(`obsidianDir (${resolve(obsidianDir)})`);
      }
    } catch (error: any) {
      // 9009 is cmd.exe's locale-independent "command not found" exit code (win32 shell path).
      const spawnFailed = error?.code === "ENOENT" || error?.code === "EINVAL" || error?.code === 9009 ||
        /is not recognized|command not found|ENOENT/i.test(`${error?.message ?? ""} ${error?.stderr ?? ""}`);
      return {
        content: [
          {
            type: "text",
            text: [
              spawnFailed
                ? "Graphify CLI is not runnable on this platform (could not be spawned)."
                : "Graphify CLI did not run.",
              `repo memory folder is ready for Graphify: ${memoryDir}`,
              `expected output dir: ${outputDir}`,
              "Install/enable graphify, then run:",
              `graphify extract "${cwd}" --out "${outputDir}"${obsidianDir ? ` --obsidian-dir "${resolve(obsidianDir)}"` : ""}`,
              error?.message ? `error: ${error.message}` : ""
            ].filter(Boolean).join("\n")
          }
        ]
      };
    }

    // A3-T11: initProject defaults to false — installing project-scoped files mutates the caller's
    // repo (AGENTS.md section, .codex/skills), so it must be opt-in. Kept outside the sync try so a
    // failed install is reported as a note, not as a failed sync.
    let installNote = "";
    if (initProject === true) {
      try {
        await ensureGraphifyProject(cwd);
      } catch (error: any) {
        installNote = `\nnote: initProject install failed: ${error?.message ?? error}`;
      }
    }

    const ignoredNote = ignored.length
      ? `\nignored (update mode does not accept them): ${ignored.join(", ")}`
      : "";
    return { content: [{ type: "text", text: `Graphify synced (${mode}).\nrepo: ${cwd}\nmemories: ${memoryDir}\nout: ${graphOut}${ignoredNote}${installNote}` }] };
  }
);

}
