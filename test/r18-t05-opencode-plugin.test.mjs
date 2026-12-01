// R18-T05 regression (Q4). integrations/opencode/plugin.ts is outside the repo tsconfig include
// (§P11), so this test transpiles the template itself and drives the transpiled adapter against
// stubbed child_process/fs. Run: node --test test/r18-t05-opencode-plugin.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { root } from "../scripts/verify-lib.mjs";

const tmpDirs = [];
after(() => { for (const dir of tmpDirs.reverse()) rmSync(dir, { recursive: true, force: true }); });

test("R18-T05 opencode plugin template: transpile, spawn env parity (Q4), dispose session_id, fail-open tool output", async () => {
  const ts = (await import("typescript")).default;
  const source = readFileSync(join(root, "integrations", "opencode", "plugin.ts"), "utf8");
  const out = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const diags = (out.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "));
  assert.equal(diags.length, 0, `plugin.ts template must transpile cleanly: ${diags.join("; ")}`);

  const dir = mkdtempSync(join(tmpdir(), "test-r18t05-plugin-"));
  tmpDirs.push(dir);
  const stubCp = join(dir, "stub-child-process.mjs");
  writeFileSync(stubCp, [
    "export const spawnCalls = [];",
    "export function spawn(cmd, args, opts) {",
    "  const call = { cmd, args, opts, stdin: \"\" };",
    "  spawnCalls.push(call);",
    "  return {",
    "    stdin: { write: (s) => { call.stdin += String(s); }, end: () => {} },",
    "    stdout: { on: () => {} },",
    "    on: (event, cb) => { if (event === \"close\") setImmediate(() => cb(0)); },",
    "    unref: () => {},",
    "  };",
    "}",
    "",
  ].join("\n"), "utf8");
  const stubFs = join(dir, "stub-fs.mjs");
  writeFileSync(stubFs, "export function readFileSync() { throw new Error(\"no opencode config in fixture\"); }\n", "utf8");

  const js = out.outputText
    .replace('"child_process"', JSON.stringify(pathToFileURL(stubCp).href))
    .replace('"fs"', JSON.stringify(pathToFileURL(stubFs).href));
  const pluginPath = join(dir, "plugin.mjs");
  writeFileSync(pluginPath, js, "utf8");

  const { spawnCalls } = await import(pathToFileURL(stubCp).href);
  const plugin = (await import(pathToFileURL(pluginPath).href)).default;
  const hooks = await plugin({ directory: "/repos/fixture" });

  // Q4 env parity: the hook child gets the config source (persistent ambient env) explicitly.
  // A sentinel loadConfig var set before the spawn must reach the child — and so must EVERY
  // ambient var, so no allowlist can rot behind loadConfig() additions
  // (docs/knowledge/installer-mcp-env-must-match-loadconfig-defaults.md).
  const sentinelKey = "MEMORY_MANAGER_DATA_DIR";
  const originalSentinel = process.env[sentinelKey];
  try {
    process.env[sentinelKey] = join(dir, "sentinel-store");
    await hooks.event({ event: { type: "session.created", properties: { info: { id: "ses_fixture" } } } });
    assert.equal(spawnCalls.length, 1, "session.created must spawn exactly one SessionStart hook.");
    const start = spawnCalls[0];
    assert.ok(start.args?.[1] === "SessionStart" && start.args?.[2] === "opencode", "SessionStart fires with harness opencode.");
    assert.equal(JSON.parse(start.stdin).session_id, "ses_fixture", "SessionStart payload carries the created session id.");
    assert.ok(start.opts?.env, "spawn must explicitly inject the config source env into the hook child (Q4).");
    assert.equal(start.opts.env[sentinelKey], process.env[sentinelKey], "hook child env must carry the ambient loadConfig var (store parity).");
    const dropped = Object.keys(process.env).filter((k) => process.env[k] !== undefined && start.opts.env[k] !== process.env[k]);
    assert.equal(dropped.length, 0, `hook child env must carry EVERY ambient var, not an allowlist (dropped: ${dropped.slice(0, 5).join(", ")}).`);
  } finally {
    if (originalSentinel === undefined) delete process.env[sentinelKey];
    else process.env[sentinelKey] = originalSentinel;
  }

  // Fail-open serialization: cyclic and undefined tool output/args must not throw in the handler
  // (a throw would break the opencode turn) and must still fire a serializable PostToolUse.
  const cyclic = { name: "c" };
  cyclic.self = cyclic;
  await hooks["tool.execute.after"]({ tool: "mystery", args: cyclic, sessionID: "ses_fixture" }, { output: cyclic });
  await hooks["tool.execute.after"]({ tool: "voidtool", args: "ok", sessionID: "ses_fixture" }, { output: undefined });
  assert.equal(spawnCalls.length, 3, "cyclic/undefined tool output must still fire PostToolUse (fail-open).");
  const post = JSON.parse(spawnCalls[1].stdin);
  assert.ok(post.tool_name === "mystery" && typeof post.tool_response === "string", "cyclic tool output serializes fail-open to a string.");
  assert.ok(typeof JSON.parse(spawnCalls[2].stdin).tool_response === "string", "undefined tool output serializes fail-open to a string.");

  // dispose with no chat.message in between: the final Stop must carry the session.created id
  // (regression: a `const sessionId` shadow left the module id empty).
  await hooks.dispose();
  const stop = spawnCalls[spawnCalls.length - 1];
  assert.equal(stop.args?.[1], "Stop", "dispose fires the final Stop.");
  assert.equal(JSON.parse(stop.stdin).session_id, "ses_fixture", "dispose Stop must carry the session.created id (sessionId shadow).");
});
