// Read-only loopback dashboard (src/dashboard.ts): /api/state JSON + HTML shell.
// Run: node --test test/dashboard.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanups = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

test("dashboard serves state JSON from store files and an HTML shell", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "test-dashboard-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  writeFileSync(join(dataDir, "memories.jsonl"), [
    JSON.stringify({ id: "m1", kind: "insight", title: "t", summary: "s", state: "promoted", occurredAt: "2026-07-01T00:00:00.000Z", project: "p", harness: "h" }),
    JSON.stringify({ id: "m2", kind: "failure", title: "t2", summary: "s2", state: "candidate", occurredAt: "2026-07-02T00:00:00.000Z", project: "p", harness: "h" })
  ].join("\n") + "\n", "utf8");
  writeFileSync(join(dataDir, "candidates.jsonl"),
    JSON.stringify({ id: "cand-1", state: "candidate", kind: "preference", title: "likes tabs", summary: "sum", project: "proj", harness: "codex", extractedAt: "2026-07-03T00:00:00.000Z",
      futureUse: "future formatting choices", stability: "high", confidence: "medium", specificity: "high",
      evidence: { text: "user said: always use tabs", checkpointId: "cp-1", eventIds: [], windowStart: "", windowEnd: "" } }) + "\n", "utf8");
  writeFileSync(join(dataDir, "hook-events.jsonl"), [
    JSON.stringify({ event: "UserPromptSubmit", receivedAt: "2026-07-03T01:00:00.000Z", harness: "codex", cwd: "/x/proj", payload: { prompt: "hello" } }),
    JSON.stringify({ event: "PostToolUse", receivedAt: "2026-07-03T01:00:01.000Z", harness: "codex", cwd: "/x/proj" }),
    JSON.stringify({ event: "PostToolUse", receivedAt: "2026-07-03T01:00:02.000Z", harness: "codex", cwd: "/x/proj" })
  ].join("\n") + "\n", "utf8");

  process.env.MEMORY_MANAGER_DATA_DIR = dataDir;
  const { loadConfig } = await import("../dist/config.js");
  const { createDashboard } = await import("../dist/dashboard.js");
  const server = createDashboard(loadConfig());
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

  const state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  assert.equal(state.pipeline.promoted, 1);
  assert.equal(state.pipeline.candidate, 1);
  assert.equal(state.candidates.length, 1);
  assert.equal(state.candidatesTotal, 1, "total open count must ride the state (the table is only a page)");
  assert.equal(state.candidates[0].id, "cand-1");
  assert.equal(state.candidates[0].title, "likes tabs");
  assert.equal(state.candidates[0].summary, "sum", "review rows must carry the summary for the detail view");
  // The reviewer judges from the extractor's own materials — they must reach the detail view.
  assert.equal(state.candidates[0].futureUse, "future formatting choices");
  assert.equal(state.candidates[0].stability, "high");
  assert.equal(state.candidates[0].confidence, "medium");
  assert.equal(state.candidates[0].specificity, "high");
  assert.equal(state.candidates[0].evidenceText, "user said: always use tabs", "evidence excerpt must surface");
  assert.equal(state.candidates[0].evidenceLength, "user said: always use tabs".length,
    "full evidence length must surface so thin evidence is distinguishable from a truncated excerpt");
  assert.ok(state.logs.some((line) => line.includes("UserPromptSubmit")), "log tail must surface hook events");
  // Consecutive identical lines (timestamp aside) collapse to one row with a ×N counter.
  assert.ok(state.logs.some((line) => line.includes("PostToolUse") && line.includes("×2")), "duplicate log lines must collapse to ×N");
  assert.equal(state.logs.filter((line) => line.includes("PostToolUse")).length, 1, "collapsed lines must not repeat");
  assert.ok(state.providers.extract.model, "provider summary must name the extract model");

  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<html/i);
  assert.match(html, /class="chrome-shell"/, "dashboard must use the shared AR/Igor app shell");
  assert.match(html, /--ar-sidebar:/, "dashboard must expose the shared AR/Igor theme palette");
  assert.match(html, /id="theme-light"/, "dashboard must offer an explicit light theme control");
  assert.match(html, /id="theme-dark"/, "dashboard must offer an explicit dark theme control");
  assert.match(html, /@media \(max-width:\s*680px\)/, "sidebar layout must collapse for narrow screens");
  assert.match(html, /--shell-header-height:65px/, "fixed shell geometry must share one source of truth");
  assert.match(html, /setTheme\("light", true\)/, "an explicit theme choice must be persisted");
  assert.match(
    html,
    /setTheme\(document\.documentElement\.dataset\.theme === "dark" \? "dark" : "light", false\)/,
    "the initial system theme must not be persisted as an explicit choice",
  );
  assert.match(html, /\.statusline > span:not\(#err\)/, "mobile status compaction must preserve refresh errors");
  assert.match(html, /id="status-separator" hidden/, "empty header status must not leave an orphan separator");
  assert.match(
    html,
    /if \(statusSeparator\.hidden !== hideStatusSeparator\) statusSeparator\.hidden = hideStatusSeparator/,
    "polling must update separator visibility only when its state changes",
  );
  assert.match(
    html,
    /addEventListener\("hashchange", \(\) => showPage\(location\.hash\.slice\(1\)\)\)/,
    "browser hash navigation must keep the active view synchronized with the URL",
  );
  const { DASHBOARD_CLIENT } = await import("../dist/dashboard-client.js");
  assert.doesNotMatch(DASHBOARD_CLIENT, /\.innerHTML|insertAdjacentHTML|outerHTML\s*=/,
    "store and provider strings must only reach inert DOM sinks");
  assert.match(DASHBOARD_CLIENT, /textContent/, "the compiled client must retain text-only rendering");
  assert.match(html, /id="s-igor-account"/, "settings must expose the active Igor account selector");
  assert.match(html, /id="igor-account-state"[^>]*aria-live="polite"/,
    "selector state changes must be announced accessibly");
  assert.match(html, /id="copy-igor-account"/, "full Igor IDs need a copy affordance");
  assert.match(html, /id="refresh-igor-accounts"/, "unavailable and stale selectors need a retry affordance");
  assert.doesNotMatch(html, /igor default\/primary|id="s-igor-provider"/,
    "MM must not expose provider/default routing or lifecycle controls");
  assert.match(DASHBOARD_CLIENT, /stale/, "saved-but-missing account IDs must remain visibly stale");
  assert.match(DASHBOARD_CLIENT, /navigator\.clipboard\.writeText/,
    "the selector must copy the full active account ID");
});

test("changing Igor account provider clears only catalog-known incompatible models", async () => {
  const { compatibleIgorModelValue } = await import("../dist/dashboard-client.js");
  const models = [
    { id: "gpt-5.6-luna", provider: "codex" },
    { id: "claude-sonnet-4", provider: "claude" },
  ];
  assert.equal(
    compatibleIgorModelValue("claude-sonnet-4", "codex", models),
    "",
    "a model assigned to the previous account provider must be cleared",
  );
  assert.equal(
    compatibleIgorModelValue("gpt-5.6-luna", "codex", models),
    "gpt-5.6-luna",
    "a model belonging to the selected account provider must survive",
  );
  assert.equal(
    compatibleIgorModelValue("private-unlisted-model", "codex", models),
    "private-unlisted-model",
    "an unknown saved model cannot be judged and must survive",
  );
});
