import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withLocalTransformersEnvironment } from "./local-transformers.js";
import { DEFAULT_LOCAL_EMBED_MODEL, readSettings, writeSettings } from "./settings.js";
import type { AppConfig } from "./config.js";

export type LocalEmbeddingOutput = { data: ArrayLike<number> };
export type LocalEmbeddingPipeline = (text: string, options: { pooling: "mean"; normalize: true }) => Promise<LocalEmbeddingOutput>;
export type LocalEmbeddingSetupFactory = (model: string, cacheDir: string) => Promise<LocalEmbeddingPipeline>;

export type LocalEmbeddingSetupOptions = {
  dataDir: string;
  consent: boolean;
  factory?: LocalEmbeddingSetupFactory;
  // The MCP server's MemoryStore shares this object, so update it only after persistence succeeds.
  runtimeConfig?: Pick<AppConfig, "embedModel">;
};

export type LocalEmbeddingSetupResult =
  | { configured: false; message: string }
  | { configured: true; message: string; model: string; cacheDir: string; dimensions: number };

export function localEmbeddingSetupGuidance(model: string, cacheDir: string): string {
  return [
    "Local embedding setup needs your explicit consent before downloading a model.",
    `model: ${model} (approximately 140 MB)`,
    `cache: ${cacheDir}`,
    "Only model weights are downloaded; your memory and prompt data do not leave this machine.",
    "Confirm consent to download the model, run one local smoke embedding, and save the local embedding settings."
  ].join("\n");
}

async function createDownloadPipeline(model: string, cacheDir: string): Promise<LocalEmbeddingPipeline> {
  const transformers = await import("@huggingface/transformers");
  const pipelineFactory = transformers.pipeline as unknown as (task: string, model: string, options: Record<string, string>) => Promise<LocalEmbeddingPipeline>;
  return pipelineFactory("feature-extraction", model, { dtype: "q8" });
}

function checkedDimensions(output: LocalEmbeddingOutput): number {
  const values = Array.from(output.data);
  if (values.length === 0 || !values.every((value) => typeof value === "number" && Number.isFinite(value))) {
    throw new Error("Local embedding smoke test returned no finite embedding values.");
  }
  return values.length;
}

// MCP and the standalone CLI deliberately share this entire sequence so neither can download or
// persist a partial local-provider configuration through a different path.
export async function setupLocalEmbedding(options: LocalEmbeddingSetupOptions): Promise<LocalEmbeddingSetupResult> {
  const model = DEFAULT_LOCAL_EMBED_MODEL;
  const cacheDir = join(options.dataDir, "models");
  const guidance = localEmbeddingSetupGuidance(model, cacheDir);
  if (!options.consent) return { configured: false, message: guidance };

  // The downloader owns model-cache writes. Creating its parent is a consented setup mutation, never
  // a side effect of the guidance-only path above.
  await mkdir(cacheDir, { recursive: true });
  const factory = options.factory ?? createDownloadPipeline;
  // The model download and smoke embedding are one exclusive ownership window for transformers.js's
  // global environment. Runtime initialization waits and always runs with remote models disabled.
  const dimensions = await withLocalTransformersEnvironment(cacheDir, true, async () => {
    const pipeline = await factory(model, cacheDir);
    const output = await pipeline("Local embedding setup smoke test.", { pooling: "mean", normalize: true });
    return checkedDimensions(output);
  });

  // Persist only after the downloader and inference both succeeded. Keeping the preexisting settings
  // untouched on either failure lets users retry safely without a broken `embedProvider: local` state.
  await mkdir(options.dataDir, { recursive: true });
  await writeSettings(options.dataDir, { ...readSettings(options.dataDir), embedProvider: "local", embedModel: model });
  if (options.runtimeConfig) options.runtimeConfig.embedModel = model;
  return {
    configured: true,
    model,
    cacheDir,
    dimensions,
    message: [`Local embedding is ready.`, `model: ${model}`, `cache: ${cacheDir}`, `dimensions: ${dimensions}`].join("\n")
  };
}
