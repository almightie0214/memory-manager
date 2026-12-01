import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type DeterministicAnalysis = {
  cwd: string;
  git?: {
    branch?: string;
    status?: string;
    root?: string;
  };
  package?: {
    name?: string;
    scripts?: string[];
  };
  files: {
    hasPackageJson: boolean;
    hasTsconfig: boolean;
    hasCodexPlugin: boolean;
  };
};

export function inspectWorkspace(cwd = process.cwd()): DeterministicAnalysis {
  const dir = resolve(cwd);
  const packageJson = readJson(join(dir, "package.json"));

  return {
    cwd: dir,
    git: {
      root: git(dir, ["rev-parse", "--show-toplevel"]),
      branch: git(dir, ["branch", "--show-current"]),
      status: git(dir, ["status", "--short"])
    },
    package: packageJson
      ? {
          name: packageJson.name,
          scripts: packageJson.scripts ? Object.keys(packageJson.scripts) : []
        }
      : undefined,
    files: {
      hasPackageJson: existsSync(join(dir, "package.json")),
      hasTsconfig: existsSync(join(dir, "tsconfig.json")),
      hasCodexPlugin: existsSync(join(dir, ".codex-plugin", "plugin.json"))
    }
  };
}

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function readJson(path: string): any | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
