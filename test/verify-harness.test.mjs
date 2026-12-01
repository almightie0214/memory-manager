import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  VERIFY_EVENT_PREFIX,
  assertExactManifest,
  createVerifyHelpers,
  runVerifySuites
} from "../scripts/verify-lib.mjs";

test("verification helpers reject incomplete and over-complete success paths", () => {
  const incomplete = createVerifyHelpers({ expectedChecks: 2 });
  incomplete.step("only check", () => {});
  assert.throws(() => incomplete.assertComplete(), /expected exactly 2 checks, completed 1/i);

  const complete = createVerifyHelpers({ expectedChecks: 1 });
  complete.step("expected check", () => {});
  assert.doesNotThrow(() => complete.assertComplete());

  const extra = createVerifyHelpers({ expectedChecks: 1 });
  extra.step("first", () => {});
  extra.step("unexpected second", () => {});
  assert.throws(() => extra.assertComplete(), /expected exactly 1 checks, completed 2/i);
});

test("verification manifests reject omitted, duplicated, renamed, and unexpected entries", () => {
  const expected = ["build", "native tests", "contract"];
  assert.doesNotThrow(() => assertExactManifest(expected, expected, "offline suites"));
  for (const actual of [
    ["build", "contract"],
    ["build", "native tests", "native tests"],
    ["build", "renamed native tests", "contract"],
    ["build", "native tests", "contract", "unexpected"]
  ]) {
    assert.throws(() => assertExactManifest(actual, expected, "offline suites"), /offline suites manifest mismatch/i);
  }
});

test("suite runner isolates process state and preserves exact step order", () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-harness-isolation-"));
  try {
    const first = join(dir, "first.mjs");
    const second = join(dir, "second.mjs");
    writeFileSync(first, `
export const expectedSteps = ["leak attempt"];
export async function runSuite({ helpers }) {
  helpers.step("leak attempt", () => {
    process.env.VERIFY_LEAK_PROBE = "leaked";
    globalThis.verifyLeakProbe = true;
  });
}
`, "utf8");
    writeFileSync(second, `
export const expectedSteps = ["is isolated"];
export async function runSuite({ helpers }) {
  helpers.step("is isolated", () => {
    helpers.assert(process.env.VERIFY_LEAK_PROBE === undefined, "environment leaked across workers");
    helpers.assert(globalThis.verifyLeakProbe === undefined, "module global leaked across workers");
  });
}
`, "utf8");
    const steps = runVerifySuites({
      lane: "offline",
      manifest: [{ name: "first", path: first }, { name: "second", path: second }]
    });
    assert.deepEqual(steps, ["leak attempt", "is isolated"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("suite runner rejects missing work, missing suites, and hard exits", () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-harness-failures-"));
  try {
    const incomplete = join(dir, "incomplete.mjs");
    writeFileSync(incomplete, `
export const expectedSteps = ["runs", "omitted"];
export async function runSuite({ helpers }) {
  helpers.step("runs", () => {});
}
`, "utf8");
    assert.throws(
      () => runVerifySuites({ lane: "offline", manifest: [{ name: "incomplete", path: incomplete }] }),
      /failed with exit 1 after 1\/2 steps/i
    );
    assert.throws(
      () => runVerifySuites({ lane: "offline", manifest: [{ name: "missing", path: join(dir, "missing.mjs") }] }),
      /suite is missing/i
    );

    const hardExit = join(dir, "hard-exit.mjs");
    writeFileSync(hardExit, `
export const expectedSteps = ["never completes"];
export async function runSuite() {
  process.exit(23);
}
`, "utf8");
    let failure;
    try {
      runVerifySuites({ lane: "offline", manifest: [{ name: "hard-exit", path: hardExit }] });
    } catch (error) {
      failure = error;
    }
    assert.match(String(failure?.message), /failed with exit 23 after 0\/1 steps/i);
    assert(failure.tempRoots.some((path) => existsSync(path)), "hard-exit diagnostics must preserve the suite temp root");
    for (const path of failure.tempRoots) rmSync(path, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("suite runner rejects malformed structured events", () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-harness-events-"));
  try {
    const suite = join(dir, "suite.mjs");
    const worker = join(dir, "worker.mjs");
    writeFileSync(suite, "export const expectedSteps = ['x']; export async function runSuite() {}", "utf8");
    writeFileSync(worker, `process.stdout.write(${JSON.stringify(VERIFY_EVENT_PREFIX)} + "{broken json}\\n");`, "utf8");
    assert.throws(
      () => runVerifySuites({
        lane: "offline",
        manifest: [{ name: "malformed", path: suite }],
        workerPath: worker
      }),
      /malformed verification event/i
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
