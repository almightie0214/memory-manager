#!/usr/bin/env node
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { assertExactManifest, root, runVerifySuites } from "./verify-lib.mjs";

const suiteDir = join(root, "scripts", "verify", "integration");
const suiteNames = [
  "foundation",
  "extraction-drain",
  "lifecycle-ranking",
  "attribution-correction",
  "mcp",
  "hooks-knowledge"
];
const manifest = suiteNames.map((name) => ({
  name,
  path: join(suiteDir, `${name}.mjs`)
}));
const expected = JSON.parse(readFileSync(join(root, "scripts", "verify-step-manifests.json"), "utf8")).integration;

try {
  assertExactManifest(
    readdirSync(suiteDir).filter((name) => name.endsWith(".mjs")).sort(),
    suiteNames.map((name) => `${name}.mjs`).sort(),
    "integration suite files"
  );
  const completed = runVerifySuites({
    lane: "integration",
    manifest,
    config: {
      ollamaHost: process.env.OLLAMA_HOST ?? "http://localhost:11434",
      embedModel: process.env.OLLAMA_EMBED_MODEL ?? "nomic-embed-text",
      extractModel: process.env.OLLAMA_EXTRACT_MODEL ?? process.env.OLLAMA_MODEL ?? "qwen3:8b"
    }
  });
  assertExactManifest(completed, expected, "integration verification steps");
  console.log("");
  console.log("Verification passed.");
  console.log("");
  for (const name of completed) console.log(`PASS ${name}`);
} catch (error) {
  console.error("");
  console.error("Verification failed.");
  console.error(error?.stack ?? error?.message ?? String(error));
  if (error?.tempRoots?.length) {
    console.error("Suite temp roots preserved for inspection:");
    for (const dir of error.tempRoots) console.error(`  ${dir}`);
  }
  process.exitCode = 1;
}
