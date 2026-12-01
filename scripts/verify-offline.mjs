#!/usr/bin/env node
// Deterministic build/store/config/text/graph verification with no live Ollama dependency.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { assertExactManifest, root, runVerifySuites } from "./verify-lib.mjs";

const suiteDir = join(root, "scripts", "verify", "offline");
const suiteNames = [
  "contracts-config",
  "store-durability",
  "hooks-context",
  "drain-session",
  "operations-install",
  "knowledge-recall",
  "operations-eval"
];
const manifest = suiteNames.map((name) => ({
  name,
  path: join(suiteDir, `${name}.mjs`)
}));
const expected = JSON.parse(readFileSync(join(root, "scripts", "verify-step-manifests.json"), "utf8")).offline;

try {
  assertExactManifest(
    readdirSync(suiteDir).filter((name) => name.endsWith(".mjs")).sort(),
    suiteNames.map((name) => `${name}.mjs`).sort(),
    "offline suite files"
  );
  const completed = runVerifySuites({ lane: "offline", manifest });
  assertExactManifest(completed, expected, "offline verification steps");
  console.log("");
  console.log("Offline verification passed.");
  console.log("");
  for (const name of completed) console.log(`PASS ${name}`);
} catch (error) {
  console.error("");
  console.error("Offline verification failed.");
  console.error(error?.stack ?? error?.message ?? String(error));
  if (error?.tempRoots?.length) {
    console.error("Suite temp roots preserved for inspection:");
    for (const dir of error.tempRoots) console.error(`  ${dir}`);
  }
  process.exitCode = 1;
}
