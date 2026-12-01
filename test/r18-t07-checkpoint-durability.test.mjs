// R18-T07 regression. Imports dist/ — build first (npm test does via pretest).
// Run: node --test test/r18-t07-checkpoint-durability.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { makeStore } from "../scripts/verify-lib.mjs";

const tmpDirs = [];
after(() => { for (const dir of tmpDirs.reverse()) rmSync(dir, { recursive: true, force: true }); });

test("checkpoint-boundary appends are fsync'd, event before marker; plain events stay fast (R18-T07)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "test-r18t07-durability-"));
  tmpDirs.push(dataDir);
  const store = await makeStore(dataDir);
  // Spy on the fsync seams (TS-private, runtime-visible): appendLineSynced is the durable append,
  // syncFileIfExists is the marker-time event-log flush. Both delegate to the real implementation.
  const proto = Object.getPrototypeOf(store);
  const synced = [];
  store.appendLineSynced = function (path, line) { synced.push(basename(path)); return proto.appendLineSynced.call(this, path, line); };
  store.syncFileIfExists = function (path) { synced.push(`flush:${basename(path)}`); return proto.syncFileIfExists.call(this, path); };

  // R18-T07: a checkpoint-carrying event (Stop/PreCompact) must land via the fsync'd path,
  // event file BEFORE marker — a durable marker must never outlive its originating event.
  await store.appendRawEvent({ event: "Stop", receivedAt: "2026-07-10T00:00:00.000Z", cwd: "/repos/beta", harness: "codex", payload: { summary: "turn done" } });
  assert.deepEqual(synced, ["hook-events.jsonl", "checkpoints.jsonl"], "Checkpoint boundary must fsync event then marker.");

  // Non-checkpoint events keep the plain fast append (per-event fsync stays rejected).
  synced.length = 0;
  await store.appendRawEvent({ event: "PostToolUse", receivedAt: "2026-07-10T00:00:01.000Z", cwd: "/repos/beta", harness: "codex", payload: { status: "success" } });
  assert.equal(synced.length, 0, `A non-checkpoint event must use the plain append path. Got: ${JSON.stringify(synced)}`);
  const rawLines = readFileSync(join(dataDir, "hook-events.jsonl"), "utf8").trim().split(/\r?\n/);
  assert.equal(rawLines.length, 2, `Both events must land in hook-events.jsonl. Got ${rawLines.length} lines.`);

  // finish_task's explicit marker is a checkpoint boundary too: flush the (plain-appended) event
  // log first so the durable marker cannot claim a window whose events are still OS-buffered.
  synced.length = 0;
  await store.finishTask({ task: "durability contract", outcome: "done", status: "success" });
  assert.deepEqual(synced, ["flush:hook-events.jsonl", "checkpoints.jsonl"], "finish_task marker must flush the event log then fsync the marker.");
});
