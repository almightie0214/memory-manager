#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { ingestLearningEvidenceFile } from "./evidence.js";
import { MemoryStore } from "./store.js";

async function main(): Promise<void> {
  const sourcePath = process.argv[2];
  if (!sourcePath) {
    throw new Error("usage: self-improvement-memory-ingest <evidence.jsonl>");
  }
  const store = new MemoryStore(loadConfig());
  const result = await ingestLearningEvidenceFile(sourcePath, store);
  process.stdout.write(JSON.stringify(result) + "\n");
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`evidence-ingest: ${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  });
}
