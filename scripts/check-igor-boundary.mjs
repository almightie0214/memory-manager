import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const files = execFileSync("git", [
  "ls-files",
  "src/*.ts",
  "src/**/*.ts",
  "scripts/*.mjs",
  "scripts/**/*.mjs",
], { encoding: "utf8" })
  .split(/\r?\n/)
  .filter(Boolean);
const owners = new Set(["src/igor-client.ts", "src/igor-protocol.ts"]);
const findings = [];

for (const file of files) {
  if (!existsSync(file) || file === "scripts/check-igor-boundary.mjs") continue;
  const source = readFileSync(file, "utf8");
  if (!owners.has(file)) {
    for (const [label, pattern] of [
      ["Igor CLI/JSONL coupling", /(?:igor[^\n]{0,100}(?:--jsonl|--stdin)|SELF_IMPROVE_IGOR_CMD)/i],
      ["direct Igor/provider credential read", /(?:\.igor[\\/].*(?:credential|account)|\.codex[\\/]auth\.json|\.claude[\\/]\.credentials\.json)/i],
    ]) {
      if (pattern.test(source)) findings.push(`${file}: ${label}`);
    }
  }
  if (/dashboard-(?:page|client|state)\.ts$/.test(file)
    && /\b(?:ambient|default|primary|fallback)\s+Igor\s+account\b/i.test(source)) {
    findings.push(`${file}: implicit Igor account UI`);
  }
}

assert.deepEqual(
  findings,
  [],
  `typed Igor boundary violations:\n${findings.join("\n")}`,
);
console.log(`typed Igor boundary ok (${files.length} files)`);
