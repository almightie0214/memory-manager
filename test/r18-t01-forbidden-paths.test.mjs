// R18-T01 regression (design plan §T1/§P1). Requires a prior build only for gate parity — this file
// itself touches no dist import. Run: node --test test/r18-t01-forbidden-paths.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, root } from "../scripts/verify-lib.mjs";

test("R18-T01 forbidden-path guard: no personal data tracked in git", () => {
  // Personal memory/runtime data must never be tracked: .gitignore only stops NEW files, so an
  // already-tracked leak (06fe0dd left 4 files tracked) passes silently without this git ls-files check.
  const forbidden = /^(data(\.[^/]*)?\/|\.memory\/|\.relay\/|\.env$)/;
  const findForbidden = (paths) => paths.filter((path) => forbidden.test(path));
  // Synthetic probe: the matcher itself must flag a forbidden path and pass a benign one.
  assert.equal(
    findForbidden(["data.synthetic-backup/memories.jsonl", "data/x.jsonl", ".memory/a", ".env", "src/store.ts", "docs/data-notes.md"]).length,
    4,
    "Forbidden-path matcher must flag data*/.memory/.env paths and pass benign ones.",
  );
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const hits = findForbidden(tracked);
  assert.equal(hits.length, 0, `Personal data paths are tracked in git — untrack them (git rm --cached): ${hits.join(", ")}`);
});
