#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { join } from "node:path";
import { DEFAULT_LOCAL_EMBED_MODEL, resolveDataDir } from "./settings.js";
import { localEmbeddingSetupGuidance, setupLocalEmbedding } from "./local-embed-setup.js";

const yes = process.argv.slice(2).includes("--yes");
const unknown = process.argv.slice(2).find((arg) => arg !== "--yes");
if (unknown) {
  process.stderr.write(`Unknown option: ${unknown}\nUsage: npm run setup:local-embed -- [--yes]\n`);
  process.exitCode = 2;
} else {
  const dataDir = resolveDataDir();
  const guidance = localEmbeddingSetupGuidance(DEFAULT_LOCAL_EMBED_MODEL, join(dataDir, "models"));
  process.stdout.write(`${guidance}\n`);
  let consent = yes;
  if (!consent) {
    if (!stdin.isTTY || !stdout.isTTY) {
      process.stderr.write("Non-interactive setup requires --yes to explicitly consent. No settings were changed.\n");
      process.exitCode = 1;
    } else {
      const prompt = createInterface({ input: stdin, output: stdout });
      try {
        consent = /^y(?:es)?$/i.test((await prompt.question("Download this local model and enable it? [y/N] ")).trim());
      } finally {
        prompt.close();
      }
    }
  }
  if (process.exitCode === undefined) {
    if (!consent) {
      process.stdout.write("No consent received. No settings were changed.\n");
    } else {
      try {
        const result = await setupLocalEmbedding({ dataDir, consent });
        process.stdout.write(`${result.message}\n`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Local embedding setup failed; settings were not changed. ${message}\n`);
        process.exitCode = 1;
      }
    }
  }
}
