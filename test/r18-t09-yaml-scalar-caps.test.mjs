// R18-T09 regression (P10/P12). Imports dist/ — build first (npm test does via pretest).
// Run: node --test test/r18-t09-yaml-scalar-caps.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { memoryTemplate, root } from "../scripts/verify-lib.mjs";

const tmpDirs = [];
after(() => { for (const dir of tmpDirs.reverse()) rmSync(dir, { recursive: true, force: true }); });

test("R18-T09: YAML-safe frontmatter scalar + shared query/task caps (P10/P12)", async () => {
  const { yamlScalar } = await import(pathToFileURL(join(root, "dist", "text.js")));
  const { queryText, shortText, stringList } = await import(pathToFileURL(join(root, "dist", "schemas.js")));
  const { writeRepoMemoryNote } = await import(pathToFileURL(join(root, "dist", "integrations.js")));

  // P10: plain-safe values stay bare, so normal mirrors (state/usefulness/ids) don't churn.
  assert.equal(yamlScalar("promoted"), "promoted", "A plain state value must stay unquoted.");
  assert.ok(yamlScalar(5) === "5" && yamlScalar(true) === "true", "Numbers and booleans must stay bare scalars.");
  // Structural characters collapse to ONE JSON/YAML flow scalar that round-trips exactly.
  const forged = yamlScalar("x\nstate: forged");
  assert.ok(!forged.includes("\n") && JSON.parse(forged) === "x\nstate: forged", "A newline value must serialize as one quoted scalar and round-trip.");
  assert.equal(yamlScalar("a: b"), '"a: b"', "colon+space must force quoting.");
  assert.equal(JSON.parse(yamlScalar('he said "hi"')), 'he said "hi"', "Quotes must round-trip.");
  assert.equal(JSON.parse(yamlScalar("한글 제목")), "한글 제목", "Unicode must round-trip as one scalar.");

  // P10 end-to-end: a hostile project value cannot forge a second `state:` frontmatter line.
  const repoDir = mkdtempSync(join(tmpdir(), "test-r18t09-"));
  tmpDirs.push(repoDir);
  const mem = memoryTemplate({ id: "mem-yaml-1", title: "Yaml probe", project: "p\nstate: forged" });
  const notePath = await writeRepoMemoryNote({ repoMemoryFolder: ".memory/agent" }, mem, repoDir);
  const note = readFileSync(notePath, "utf8");
  const stateLines = note.split("\n").filter((line) => line.startsWith("state: "));
  assert.ok(stateLines.length === 1 && stateLines[0] === "state: candidate", "The mirror must carry exactly one state: line — the store's, not a forged one.");
  assert.ok(note.includes('project: "p\\nstate: forged"'), "The hostile project must be one quoted scalar in the frontmatter.");

  // P12: the shared caps reject oversized query/task/project/harness/tags as validation errors.
  assert.ok(!queryText().safeParse("").success, "Empty query/task must be rejected.");
  assert.ok(queryText().safeParse("a".repeat(4000)).success, "A query/task at the 4000 cap must be accepted.");
  assert.ok(!queryText().safeParse("a".repeat(4001)).success, "A query/task over the 4000 cap must be rejected.");
  assert.ok(!shortText().safeParse("a".repeat(201)).success, "project/harness over 200 must be rejected.");
  assert.ok(!stringList().safeParse(["a".repeat(201)]).success, "A tag over 200 must be rejected.");
  assert.ok(!stringList().safeParse(Array.from({ length: 101 }, () => "t")).success, "More than 100 tags must be rejected.");
});
