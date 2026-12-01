#!/usr/bin/env node
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import {
  VERIFY_EVENT_PREFIX,
  createVerifyHelpers,
  sanitizedEnv
} from "./verify-lib.mjs";

function emit(event) {
  process.stdout.write(`${VERIFY_EVENT_PREFIX}${JSON.stringify(event)}\n`);
}

function parseInput(serialized) {
  let input;
  try {
    input = JSON.parse(serialized);
  } catch {
    throw new Error("verification suite input must be valid JSON");
  }
  const keys = Object.keys(input).sort();
  const expectedKeys = ["config", "lane", "suite", "tempRoot", "version"];
  if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)
      || input.version !== 1
      || !["integration", "offline"].includes(input.lane)
      || typeof input.suite !== "string"
      || !isAbsolute(input.tempRoot)
      || !input.config
      || typeof input.config !== "object"
      || Array.isArray(input.config)) {
    throw new Error("verification suite input has an invalid shape");
  }
  return input;
}

let helpers;
try {
  const [suitePath, serializedInput] = process.argv.slice(2);
  if (!suitePath || serializedInput === undefined) throw new Error("verification suite worker requires a module path and serialized input");
  const input = parseInput(serializedInput);
  const clean = sanitizedEnv();
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, clean, { MEMORY_MANAGER_DATA_DIR: input.tempRoot });

  const suite = await import(pathToFileURL(suitePath));
  if (!Array.isArray(suite.expectedSteps)
      || suite.expectedSteps.length === 0
      || suite.expectedSteps.some((name) => typeof name !== "string")
      || new Set(suite.expectedSteps).size !== suite.expectedSteps.length
      || typeof suite.runSuite !== "function") {
    throw new Error(`${input.suite} does not export a valid expectedSteps/runSuite contract`);
  }

  emit({ type: "suite-start", lane: input.lane, suite: input.suite, steps: suite.expectedSteps });
  helpers = createVerifyHelpers({
    expectedStepNames: suite.expectedSteps,
    onEvent: emit
  });
  await suite.runSuite({ helpers, input });
  helpers.assertComplete();
  helpers.cleanupTmpDirs();
  emit({ type: "suite-complete", lane: input.lane, suite: input.suite });
} catch (error) {
  emit({ type: "suite-error", error: error?.stack ?? error?.message ?? String(error) });
  helpers?.printTmpDirs();
  process.exitCode = 1;
}
