// Dashboard-editable runtime settings (settings.json in the data dir). Precedence everywhere is
// settings.json > env > default — a UI choice must actually win, env stays the scriptable fallback.
// Scope is deliberately narrow: provider routing, model names, base URL, and the remote-LLM opt-in.
// The API key is env-only — a plaintext key must not land in a file the dashboard can be asked to
// serve or a backup can sweep up.
//
// Read freshness: short-lived processes (hooks, drain/status CLIs, fresh MCP servers) load these
// naturally at start. ollama.ts also re-reads per call, so provider/base/opt-in flips apply even to
// a long-running MCP server; MODEL names ride AppConfig (stamped into embeddingVersion/extractorModel
// at store construction), so a running MCP server picks model changes up on restart.
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_LOCAL_EMBED_MODEL = "nomic-ai/nomic-embed-text-v1.5";

export type MmSettings = {
  // "igor" uses one explicitly selected active managed account through the pinned RPC bundle.
  // MM receives only Igor's public account projection and never reads credential/catalog files.
  extractProvider?: "ollama" | "openai" | "igor";
  embedProvider?: "ollama" | "openai" | "local";
  extractModel?: string;
  embedModel?: string;
  // Model for the dashboard's LLM promotion review; rides the extract provider (same routing/auth).
  // Unset = extract model. Separate so review can use a stronger model than bulk extraction.
  reviewModel?: string;
  openaiBaseUrl?: string;
  igorAccountId?: string;
  allowRemoteLlm?: boolean;
};

// Single source for the data-dir resolution (config.ts delegates here) so settings and config can
// never disagree about where settings.json lives.
export function resolveDataDir(): string {
  const raw = process.env.MEMORY_MANAGER_DATA_DIR?.trim();
  return resolve(raw ? raw : join(homedir(), ".self-improvement-memory-mcp"));
}

export function settingsPath(dataDir: string): string {
  return join(dataDir, "settings.json");
}

// Parse an untrusted settings document. Known keys only; each invalid field is dropped AND named in
// `errors` — the file-read path ignores the errors (a hand-edited file must not brick the pipeline),
// the dashboard POST path rejects on any (a UI typo must fail loudly, not silently vanish).
export function parseSettings(raw: unknown): { settings: MmSettings; errors: string[] } {
  const errors: string[] = [];
  const settings: MmSettings = {};
  if (typeof raw !== "object" || raw === null) return { settings, errors: ["settings must be a JSON object"] };
  const doc = raw as Record<string, unknown>;

  {
    const v = doc.extractProvider;
    if (v !== undefined && v !== "") {
      if (v === "ollama" || v === "openai" || v === "igor") settings.extractProvider = v;
      else errors.push(`extractProvider must be "ollama", "openai" or "igor"`);
    }
  }
  {
    const v = doc.embedProvider;
    if (v !== undefined && v !== "") {
      if (v === "ollama" || v === "openai" || v === "local") settings.embedProvider = v;
      else errors.push(`embedProvider must be "ollama", "openai" or "local" (igor has no embeddings API)`);
    }
  }
  {
    const v = doc.igorAccountId;
    if (v !== undefined && v !== "") {
      if (typeof v === "string" && v.trim()) settings.igorAccountId = v.trim();
      else errors.push("igorAccountId must be a non-empty string");
    }
  }
  for (const key of ["extractModel", "embedModel", "reviewModel"] as const) {
    const v = doc[key];
    if (v === undefined || v === "") continue;
    if (typeof v === "string" && v.trim()) settings[key] = v.trim();
    else errors.push(`${key} must be a non-empty string`);
  }
  const base = doc.openaiBaseUrl;
  if (base !== undefined && base !== "") {
    let ok = false;
    if (typeof base === "string") {
      try {
        new URL(base);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (ok) settings.openaiBaseUrl = (base as string).trim().replace(/\/+$/, "");
    else errors.push("openaiBaseUrl must be a parseable URL");
  }
  const allow = doc.allowRemoteLlm;
  if (allow !== undefined && allow !== "") {
    if (typeof allow === "boolean") settings.allowRemoteLlm = allow;
    else errors.push("allowRemoteLlm must be a boolean");
  }
  // Legacy keys (including igorProvider) are ignored, never migrated into an account selection.
  return { settings, errors };
}

// Lenient file read: missing/corrupt file or invalid fields degrade to {} / dropped fields.
// Sync because config.loadConfig and the per-call provider resolution in ollama.ts are sync;
// the file is tiny and local.
export function readSettings(dataDir: string = resolveDataDir()): MmSettings {
  try {
    return parseSettings(JSON.parse(readFileSync(settingsPath(dataDir), "utf8"))).settings;
  } catch {
    return {};
  }
}

// Atomic replace (tmp + rename) so a crashed write can never leave a half-document that the
// lenient reader would degrade to {} — losing the user's saved settings.
export async function writeSettings(dataDir: string, settings: MmSettings): Promise<void> {
  const path = settingsPath(dataDir);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(settings, null, 2) + "\n", "utf8");
  await rename(tmp, path);
}
