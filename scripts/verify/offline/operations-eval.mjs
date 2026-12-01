// verify:offline — the fast gate (B9). Build + deterministic store/config/text/graph checks with
// NO Ollama dependency (no live daemon, no mock http server). `verify` stays the integration gate;
// this is the subset a pure store/config/text/graph change can run first. Every op used here
// (loadConfig, pure text/math/graph fns, store.appendRawEvent(success)/list/transitionMemory)
// avoids embedText/generateJson, so no Ollama is reached.
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeStore, memoryTemplate, root } from "../../verify-lib.mjs";

export const expectedSteps = [
  "generateJson sends think:false, falls back once on unsupported, caches the skip (R12-J1)",
  "status CLI pure helpers: log formatting, backlog, tail offset, header assembly (R13-S)",
  "A3-T01: extraction window lower bound is the same-(harness,cwd) previous checkpoint, not the global one (R10-D2)",
  "A3-T01: temporal echo window lower bound ignores the other stream's Stop (same harness+cwd only) (R6)",
  "A3-T01: a cwd-less checkpoint over a mixed-cwd window stays project-less, not mis-attributed",
  "A3-T06: correction hint narrows past ubiquitous Korean tokens; context is O2-filtered + stream-scoped",
  "A3-T08: one usefulness echo preserves correction/contradiction review flags (never auto-clears)",
  "A3-T08: correctionNote renders on formatMemory, recall injection, and mirror frontmatter (append-visible)",
  "R15-E1 label export join: hit/miss/outcome/veto, normalization, fail-open",
  "R15-E2 replay eval: identity pin, variant scoring, segmentation, sample gate",
  "R15-E3 proposal doc: scored / insufficient / identity-fail branches, propose-only shape"
];

export async function runSuite({ helpers, input }) {
  const { assert, assertRejects, mkdtempSync, step, stepAsync } = helpers;

  await stepAsync("generateJson sends think:false, falls back once on unsupported, caches the skip (R12-J1)", async () => {
    const { generateJson, OllamaError } = await import(pathToFileURL(join(root, "dist", "ollama.js")));
    const okResponse = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
    const errResponse = (status, text) => ({ ok: false, status, statusText: "err", text: async () => text, json: async () => ({}) });
    const realFetch = global.fetch;
    const bodies = [];
    try {
      // A thinking model accepts think:false — one call, body carries think:false (the reserve fix).
      global.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return okResponse({ response: '{"ok":1}' }); };
      const a = await generateJson("http://127.0.0.1:1", "think-model", "p");
      assert(JSON.stringify(a) === JSON.stringify({ ok: 1 }), "A thinking model must return parsed JSON.");
      assert(bodies.length === 1 && bodies[0].think === false, "The request body must carry think:false by default (R12-J1).");

      // A non-thinking model 400s on the field, retries once WITHOUT think, then succeeds transparently.
      bodies.length = 0;
      let calls = 0;
      global.fetch = async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        calls += 1;
        return calls === 1 ? errResponse(400, '{"error":"\\"nothink\\" does not support thinking"}') : okResponse({ response: '{"ok":2}' });
      };
      const b = await generateJson("http://127.0.0.1:1", "nothink", "p");
      assert(JSON.stringify(b) === JSON.stringify({ ok: 2 }), "The think-off retry result must reach the caller transparently.");
      assert(calls === 2, `An unsupported-thinking rejection must retry exactly once. Got ${calls} calls.`);
      assert(bodies[0].think === false && !("think" in bodies[1]), "The retry must drop the think field.");

      // The SAME (host, model) now skips think entirely — cached, no probe, no 400, a single call.
      bodies.length = 0;
      calls = 0;
      global.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); calls += 1; return okResponse({ response: '{"ok":3}' }); };
      const b2 = await generateJson("http://127.0.0.1:1", "nothink", "p");
      assert(calls === 1 && !("think" in bodies[0]), "A cached think-unsupported (host,model) must omit think with no probe (R12-J1).");
      assert(JSON.stringify(b2) === JSON.stringify({ ok: 3 }), "The cached-skip path must still return parsed JSON.");

      // Any OTHER error propagates as OllamaError, unchanged, with no retry (caller transparent).
      bodies.length = 0;
      calls = 0;
      global.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); calls += 1; return errResponse(500, "internal boom"); };
      let threw;
      try { await generateJson("http://127.0.0.1:1", "other-model", "p"); } catch (error) { threw = error; }
      assert(threw instanceof OllamaError && calls === 1, "A non-thinking error must propagate as OllamaError with no retry.");
      assert(/internal boom/.test(threw.message), "The propagated error must be unchanged.");
    } finally {
      global.fetch = realFetch;
    }
  });

  await stepAsync("status CLI pure helpers: log formatting, backlog, tail offset, header assembly (R13-S)", async () => {
    const { formatLogLine, deriveBacklog, tailReadStart, assembleHeader, HEADER_ROWS } =
      await import(pathToFileURL(join(root, "dist", "status.js")));

    // formatLogLine: a well-formed event renders source tag + kind + gist, no escape codes when color=false.
    const evLine = JSON.stringify({ event: "Stop", receivedAt: "2026-07-04T12:34:56.000Z", harness: "codex", cwd: "/repos/memory-manager", payload: { summary: "did a thing" } });
    const ev = formatLogLine(evLine, "event", false);
    assert(ev.includes("event"), "Event line must carry its source tag.");
    assert(ev.includes("Stop"), "Event line must carry the event kind.");
    assert(!ev.includes("\x1b["), "color=false must emit no escape sequences.");

    // An error source carries its tag + message, and renders red only when color=true.
    const errLine = JSON.stringify({ type: "drain", message: "boom", occurredAt: "2026-07-04T12:00:00.000Z" });
    const errPlain = formatLogLine(errLine, "cand-err", false);
    assert(errPlain.includes("cand-err") && errPlain.includes("boom"), "Error line must carry source tag and message.");
    const errColor = formatLogLine(errLine, "cand-err", true);
    assert(errColor.includes("\x1b[31m") && errColor.includes("\x1b[39m"), "Error source must render red when color=true.");

    // Malformed JSONL → raw truncated fallback, never a throw.
    const bad = formatLogLine("{ not json", "event", false);
    assert(typeof bad === "string" && bad.includes("not json"), "Malformed line must fall back to a raw rendering, not crash.");

    // deriveBacklog: pending = parsed records − offset (corrupt lines NOT counted, matching store
    // offsets), memory state counts, newest error ts, and per-error-file record counts.
    // R20-T01: candidate-errors rows carry a severity `kind` (skip|info|failure) stamped at write time.
    // errorCounts counts FAILURES ONLY; skip/info/legacy land in their own buckets so a pile of
    // bookkeeping skips no longer inflates the "err" health count. hook-errors is all-failure (kind-less).
    const ckptLines = [JSON.stringify({ id: "c1" }), JSON.stringify({ id: "c2" }), JSON.stringify({ id: "c3" }), "{ corrupt ckpt"].join("\n") + "\n";
    const evLines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ id: `e${i}` })).join("\n") + "\n{ corrupt ev\n";
    const backlog = deriveBacklog({
      checkpointsText: ckptLines,
      eventsText: evLines,
      memoriesText: [JSON.stringify({ state: "promoted" }), JSON.stringify({ state: "candidate" }), JSON.stringify({ state: "promoted" }), "{ corrupt"].join("\n") + "\n",
      errors: [
        { file: "candidate-errors.jsonl", text: [
          JSON.stringify({ kind: "failure", message: "x", receivedAt: "2026-07-04T01:00:00.000Z" }),
          JSON.stringify({ kind: "skip", message: "bookkeeping-only", receivedAt: "2026-07-04T02:00:00.000Z" }),
          JSON.stringify({ kind: "info", type: "echo-orphan", receivedAt: "2026-07-04T03:00:00.000Z" }),
          JSON.stringify({ message: "z legacy, no kind", receivedAt: "2026-07-04T03:30:00.000Z" }),
        ].join("\n") + "\n" },
        { file: "hook-errors.jsonl", text: JSON.stringify({ message: "y", occurredAt: "2026-07-04T05:00:00.000Z" }) + "\n" }
      ],
      state: { checkpointOffset: 1, eventOffset: 2 }
    });
    assert(backlog.pendingCheckpoints === 2, `pending checkpoints = 3 parsed − 1 = 2, corrupt line skipped. Got ${backlog.pendingCheckpoints}`);
    assert(backlog.unconsumedEvents === 3, `unconsumed events = 5 parsed − 2 = 3, corrupt line skipped. Got ${backlog.unconsumedEvents}`);
    assert(backlog.promoted === 2 && backlog.candidate === 1, `state counts must skip corrupt lines. Got ${backlog.promoted}/${backlog.candidate}`);
    assert(backlog.newestError === "2026-07-04T05:00:00.000Z", `newest error must be the max across files. Got ${backlog.newestError}`);
    const candCount = backlog.errorCounts.find((e) => e.tag === "candidate");
    const hookCount = backlog.errorCounts.find((e) => e.tag === "hook");
    assert(candCount?.count === 1 && hookCount?.count === 1, `errorCounts must count FAILURES ONLY (candidate failure=1, hook all-failure=1). Got ${JSON.stringify(backlog.errorCounts)}`);
    assert(backlog.skippedCounts.find((e) => e.tag === "candidate")?.count === 1, `skip rows must be tallied separately. Got ${JSON.stringify(backlog.skippedCounts)}`);
    assert(backlog.infoCounts.find((e) => e.tag === "candidate")?.count === 1, `info rows must be tallied separately. Got ${JSON.stringify(backlog.infoCounts)}`);
    assert(backlog.legacyCounts.find((e) => e.tag === "candidate")?.count === 1, `kind-less legacy rows must be tallied separately (cap-rotated away). Got ${JSON.stringify(backlog.legacyCounts)}`);
    assert(!backlog.skippedCounts.some((e) => e.tag === "hook") && !backlog.legacyCounts.some((e) => e.tag === "hook"), "hook-errors is all-failure: no skip/legacy bucket for it.");
    // Empty inputs degrade to zeros / null / empty, never NaN or throw.
    const zero = deriveBacklog({ checkpointsText: "", eventsText: "", memoriesText: "", errors: [], state: { checkpointOffset: 0, eventOffset: 0 } });
    assert(zero.pendingCheckpoints === 0 && zero.unconsumedEvents === 0 && zero.promoted === 0 && zero.candidate === 0 && zero.newestError === null && zero.errorCounts.length === 0, "Empty store must derive zeros, null newest error, and no error counts.");
    assert(zero.skippedCounts.length === 0 && zero.infoCounts.length === 0 && zero.legacyCounts.length === 0, "Empty store must derive empty skip/info/legacy buckets.");
    // Offset ahead of the record count (mid-rotation) clamps to zero, never negative.
    const clamped = deriveBacklog({ checkpointsText: JSON.stringify({ id: "c1" }) + "\n", eventsText: "", memoriesText: "", errors: [], state: { checkpointOffset: 5, eventOffset: 9 } });
    assert(clamped.pendingCheckpoints === 0 && clamped.unconsumedEvents === 0, "Backlog must clamp to zero when the offset leads the record count.");

    // tailReadStart: append advances (read from saved offset), size-shrink (rotation) resets to 0.
    assert(tailReadStart(100, 250) === 100, "A grown file must read from the saved offset.");
    assert(tailReadStart(100, 100) === 100, "An unchanged file reads from the saved offset (no new bytes).");
    assert(tailReadStart(100, 40) === 0, "A shrunk file (rotation) must reset the offset to 0.");

    // assembleHeader: GPU line present with values; absent GPU drops it; unreachable Ollama is shown.
    const withGpu = assembleHeader(
      { util: 12, vramUsed: 3048, vramTotal: 8192 },
      { reachable: true, models: [{ name: "ornith:9b", sizeVram: 6000000000, expiresAt: "2026-07-04T13:00:00.000Z" }], missing: [] },
      { pendingCheckpoints: 2, unconsumedEvents: 3, promoted: 5, candidate: 1, newestError: null, errorCounts: [{ tag: "candidate", count: 37 }, { tag: "hook", count: 5 }] },
      "12:34:56", "/data/mm"
    );
    const gpuLine = withGpu.find((l) => /GPU/i.test(l));
    assert(gpuLine && gpuLine.includes("12%") && gpuLine.includes("3048") && gpuLine.includes("8192"), "GPU line must show util% and VRAM used/total.");
    assert(withGpu.some((l) => /ornith:9b/.test(l)), "Ollama line must list loaded model names.");
    assert(withGpu.some((l) => l === "embed: unconfigured"), `A fresh install must surface its unconfigured embed provider. Got ${JSON.stringify(withGpu)}`);
    assert(withGpu.length === HEADER_ROWS && withGpu[2] === "embed: unconfigured" && withGpu[3].startsWith("ollama:") && withGpu[4].startsWith("pipeline:"), `GPU header must retain embed, Ollama, and pipeline rows in the live-header budget. Got ${JSON.stringify(withGpu)}`);
    assert(withGpu.some((l) => /promoted 5/.test(l) && /candidate 1/.test(l)), "Pipeline line must show memory state counts.");
    assert(withGpu.some((l) => /err .*37 candidate/.test(l) && /5 hook/.test(l)), "Pipeline line must render per-error-file counts.");
    // R20-T01: the "err" line reports failures only; skip/info/legacy render as parenthetical sub-counts
    // so a bookkeeping pile is visible without inflating the failure count.
    const withKinds = assembleHeader(
      null,
      { reachable: true, models: [], missing: [] },
      { pendingCheckpoints: 0, unconsumedEvents: 0, promoted: 0, candidate: 0, newestError: null,
        errorCounts: [{ tag: "candidate", count: 860 }], skippedCounts: [{ tag: "candidate", count: 1385 }],
        infoCounts: [{ tag: "candidate", count: 753 }], legacyCounts: [{ tag: "candidate", count: 23 }] },
      "12:34:56", "/data/mm"
    );
    assert(withKinds.some((l) => /err 860 candidate/.test(l) && /skip 1385 candidate/.test(l) && /info 753 candidate/.test(l) && /legacy 23 candidate/.test(l)),
      `Pipeline line must render failures as "err" and skip/info/legacy as parenthetical sub-counts. Got ${JSON.stringify(withKinds)}`);
    const noGpu = assembleHeader(null, { reachable: false, models: [], missing: [] }, { pendingCheckpoints: 0, unconsumedEvents: 0, promoted: 0, candidate: 0, newestError: null, errorCounts: [] }, "12:34:56", "/data/mm");
    assert(!noGpu.some((l) => /GPU/i.test(l)), "Absent GPU must drop the GPU line.");
    assert(noGpu.length < HEADER_ROWS && noGpu[1].startsWith("embed:") && noGpu[2].startsWith("ollama:") && noGpu[3].startsWith("pipeline:"), `GPU-less header must retain embed, Ollama, and pipeline rows. Got ${JSON.stringify(noGpu)}`);
    assert(noGpu.some((l) => /unreachable/.test(l)), "Unreachable Ollama must be shown as unreachable.");
    assert(noGpu.some((l) => /err none/.test(l)), "No errors must render as 'err none'.");
    // A configured model absent from /api/tags surfaces as a MODEL MISSING warning on the ollama line.
    const missing = assembleHeader(null, { reachable: true, models: [], missing: ["llama3.2"] }, { pendingCheckpoints: 0, unconsumedEvents: 0, promoted: 0, candidate: 0, newestError: null, errorCounts: [] }, "12:34:56", "/data/mm");
    assert(missing.some((l) => /MODEL MISSING: llama3\.2/.test(l)), "A missing configured model must be flagged in the header.");
    // T2: a boundary-blocked host renders as blocked (no probe ran), and an active remote opt-in is visible.
    const blockedHeader = assembleHeader(null, { reachable: false, models: [], missing: [], blocked: true }, { pendingCheckpoints: 0, unconsumedEvents: 0, promoted: 0, candidate: 0, newestError: null, errorCounts: [] }, "12:34:56", "/data/mm");
    assert(blockedHeader.some((l) => /blocked/i.test(l) && l.includes("SELF_IMPROVE_ALLOW_REMOTE_OLLAMA")), "A blocked OLLAMA_HOST must render as blocked with the opt-in hint.");
    const optInHeader = assembleHeader(null, { reachable: false, models: [], missing: [], remoteOptIn: true }, { pendingCheckpoints: 0, unconsumedEvents: 0, promoted: 0, candidate: 0, newestError: null, errorCounts: [] }, "12:34:56", "/data/mm");
    assert(optInHeader.some((l) => /remote opt-in/.test(l)), "An active remote opt-in must be visible on the ollama line.");
    // R19-T04: a pending-event backlog past the threshold surfaces a warning on the pipeline line
    // (7,212 events built up with zero signal before R19 — silence is forbidden).
    const backlogPipeline = { pendingCheckpoints: 0, unconsumedEvents: 7212, promoted: 0, candidate: 0, newestError: null, errorCounts: [] };
    const warned = assembleHeader(null, { reachable: true, models: [], missing: [] }, backlogPipeline, "12:34:56", "/data/mm", 10, "local-ready");
    assert(warned.some((l) => l === "embed: local-ready") && warned.some((l) => /BACKLOG/.test(l) && l.includes("7212") && l.includes("10")), "The legacy sixth threshold argument must still control warnings while the embed status renders separately.");
    const atThreshold = assembleHeader(null, { reachable: true, models: [], missing: [] }, { ...backlogPipeline, unconsumedEvents: 10 }, "12:34:56", "/data/mm", 10, "ollama");
    assert(atThreshold.some((l) => l === "embed: ollama") && !atThreshold.some((l) => /BACKLOG/.test(l)), "A backlog at the supplied threshold must not warn (warning only when exceeded).");
    const defaultThreshold = assembleHeader(null, { reachable: true, models: [], missing: [] }, backlogPipeline, "12:34:56", "/data/mm");
    assert(defaultThreshold.some((l) => /BACKLOG/.test(l)), "The threshold parameter must default to 2000 when omitted.");
  });

  await stepAsync("A3-T01: extraction window lower bound is the same-(harness,cwd) previous checkpoint, not the global one (R10-D2)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a3t01-window-"));
    const store = await makeStore(dataDir); // Ollama unreachable → a non-empty window fails retryable
    // One codex/A conversation event sits BETWEEN the first codex/A Stop and the next one, with a codex/B
    // Stop interleaved after it (a parallel wave sharing this dataDir). The event belongs to cpA2's window.
    await store.appendRawEvent({ id: "evA", event: "UserPromptSubmit", receivedAt: "2026-06-30T00:02:00.000Z", cwd: "/repos/A", harness: "codex", payload: { prompt: "a decision on stream A" } });
    const cps = [
      { id: "cpA1", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "codex", cwd: "/repos/A", payload: {} },
      { id: "cpB1", reason: "hook_stop", receivedAt: "2026-06-30T00:03:00.000Z", harness: "codex", cwd: "/repos/B", payload: {} },
      { id: "cpA2", reason: "hook_stop", receivedAt: "2026-06-30T00:05:00.000Z", harness: "codex", cwd: "/repos/A", payload: {} }
    ];
    writeFileSync(join(dataDir, "checkpoints.jsonl"), cps.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");

    await store.drainPending();

    // cpA1 (no A event before it) and cpB1 (no B event) advance as cwd-scoped-empty poisons. cpA2's window
    // lower bound must be its OWN previous stream marker (cpA1@00:01), which includes evA@00:02 → a
    // non-empty window → a retryable extraction attempt that leaves cpA2 pending. With the global-previous
    // bug the bound would be cpB1@00:03, excluding evA, so cpA2 would wrongly advance scoping-empty to 3.
    const state = JSON.parse(readFileSync(join(dataDir, "pipeline-state.json"), "utf8"));
    assert(state.checkpointOffset === 2, `cpA2 must stay pending because its same-stream window holds evA. Got offset ${state.checkpointOffset}.`);
    const skipped = readFileSync(join(dataDir, "candidate-errors.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((e) => typeof e.message === "string" && e.message.includes("scoping-empty")).map((e) => e.checkpointId);
    assert(skipped.includes("cpA1") && skipped.includes("cpB1"), `cpA1 and cpB1 are genuinely empty and must skip. Got: ${JSON.stringify(skipped)}`);
    assert(!skipped.includes("cpA2"), "cpA2 must NOT be reported scoping-empty — its same-stream window is non-empty.");
  });

  await stepAsync("A3-T01: temporal echo window lower bound ignores the other stream's Stop (same harness+cwd only) (R6)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a3t01-echo-"));
    const store = await makeStore(dataDir);
    // A promoted memory injected into a codex/x session and honestly echoed via the Stop payload. A claude
    // Stop from another stream interleaves between the injection and the codex Stop. The keyless codex Stop
    // resolves its echo via the temporal window (rung 3); its lower bound must skip the claude Stop, or the
    // injection@00:00 falls below the bound and the honest echo never credits.
    const mem = { ...memoryTemplate({ id: "m1", project: "x", harness: "codex", usefulness: 0 }), state: "promoted" };
    writeFileSync(join(dataDir, "memories.jsonl"), JSON.stringify(mem) + "\n", "utf8");
    await store.appendRawEvent({ id: "injX", event: "MemoryInjection", receivedAt: "2026-06-30T00:00:00.000Z", cwd: "/repos/x", harness: "codex", injectedMemoryIds: ["m1"] });
    const cps = [
      { id: "cpClaude", reason: "hook_stop", receivedAt: "2026-06-30T00:01:00.000Z", harness: "claude", cwd: "/repos/y", payload: {} },
      { id: "cpCodex", reason: "hook_stop", receivedAt: "2026-06-30T00:02:00.000Z", harness: "codex", cwd: "/repos/x", payload: { usedMemoryIds: ["m1"], sessionOutcome: "success" } }
    ];
    writeFileSync(join(dataDir, "checkpoints.jsonl"), cps.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");

    await store.drainPending(); // both Stops advance cwd-scoped-empty (no Ollama); echo credit runs inline

    const useful = Object.fromEntries((await store.list()).map((m) => [m.id, m.usefulness]));
    assert(useful.m1 === 1, `The codex echo must credit m1 across the interleaved claude Stop. Got usefulness ${useful.m1}.`);
  });

  await stepAsync("A3-T01: a cwd-less checkpoint over a mixed-cwd window stays project-less, not mis-attributed", async () => {
    const { windowProjectCwd, projectFromCwd } = await import(pathToFileURL(join(root, "dist", "extraction.js")));
    // A checkpoint that pins a cwd uses it regardless of the window.
    assert(windowProjectCwd("/repos/x", [{ cwd: "/repos/y" }]) === "/repos/x", "A cwd-pinned checkpoint uses its own cwd.");
    // A cwd-less checkpoint whose window shares one cwd adopts it.
    assert(windowProjectCwd(undefined, [{ cwd: "/repos/x" }, { cwd: "/repos/x" }]) === "/repos/x", "A single shared window cwd is adopted.");
    // A cwd-less checkpoint over a mixed-cwd window must NOT pick the last event's cwd.
    assert(windowProjectCwd(undefined, [{ cwd: "/repos/x" }, { cwd: "/repos/y" }]) === undefined, "A mixed-cwd window must stay project-less.");
    assert(projectFromCwd(windowProjectCwd(undefined, [{ cwd: "/repos/x" }, { cwd: "/repos/y" }])) === "unknown-project", "A mixed-cwd window resolves to unknown-project.");
  });

  await stepAsync("A3-T06: correction hint narrows past ubiquitous Korean tokens; context is O2-filtered + stream-scoped", async () => {
    const { hasCorrectionHint, correctionContext } = await import(pathToFileURL(join(root, "dist", "extraction.js")));
    // Ordinary edit/negation prompts must NOT charge an LLM classification.
    assert(hasCorrectionHint("이 코드 수정해줘") === false, "'수정' without a memory referent must not trigger.");
    assert(hasCorrectionHint("아니 그냥 그거 해줘") === false, "'아니' without a memory referent must not trigger.");
    // Genuine memory corrections still fire.
    assert(hasCorrectionHint("그 기억 정정해줘") === true, "'정정' fires on its own.");
    assert(hasCorrectionHint("그 기억 수정해줘") === true, "'수정' fires alongside a memory referent.");
    assert(hasCorrectionHint("그게 아니라 다른 기억이야") === true, "correction-specific phrase fires.");
    assert(hasCorrectionHint("correct that memory") === true, "English correction phrase fires.");

    // Context drops MM's own bookkeeping and other streams; the anchor prompt stays.
    const events = [
      { event: "McpRecall", harness: "codex", cwd: "/repos/beta", payload: {} },
      { event: "UserPromptSubmit", harness: "claude", cwd: "/repos/other", payload: { prompt: "other stream" } },
      { event: "PostToolUse", harness: "codex", cwd: "/repos/beta", payload: { tool: "x" } },
      { event: "MemoryInjection", harness: "codex", cwd: "/repos/beta", payload: {} },
      { event: "UserPromptSubmit", harness: "codex", cwd: "/repos/beta", payload: { prompt: "그 기억 정정해줘" } }
    ];
    const ctx = correctionContext(events, 4);
    assert(ctx.some((e) => e.event === "McpRecall" || e.event === "MemoryInjection") === false, "MM bookkeeping must not enter the context.");
    assert(ctx.some((e) => e.harness === "claude") === false, "Other-stream events must not enter the context.");
    assert(ctx[ctx.length - 1].payload.prompt === "그 기억 정정해줘", "The anchor prompt must remain last in the context.");
    assert(ctx.some((e) => e.event === "PostToolUse") === true, "Same-stream conversation events are kept.");
  });

  await stepAsync("A3-T08: one usefulness echo preserves correction/contradiction review flags (never auto-clears)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "verify-offline-a3t08-flag-"));
    const store = await makeStore(dataDir);
    const now = "2026-06-30T00:00:00.000Z";
    const flagged = (id, state, reason, usefulness) => ({
      ...memoryTemplate({ id, project: "p", harness: "codex", usefulness }),
      state, archiveCandidate: true, archiveReason: reason, archiveCandidateAt: now
    });
    writeFileSync(join(dataDir, "memories.jsonl"), [
      flagged("m-corrected", "superseded", "corrected", 0),         // committed downward transition → never clears
      flagged("m-ambiguous", "validated", "correction-ambiguous", 0), // first credited use (N=1) → stays flagged
      flagged("m-contra2", "validated", "contradicted", 1),          // second credited use (N>1) → clears
      { ...memoryTemplate({ id: "m-plain", project: "p", harness: "codex", usefulness: 0 }), state: "promoted" }
    ].map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
    // An active session that recalled all four; the agent echoes all four as "used" via finish_task.
    const ids = ["m-corrected", "m-ambiguous", "m-contra2", "m-plain"];
    writeFileSync(join(dataDir, "sessions.jsonl"), JSON.stringify({ id: "sess-1", task: "t", project: "p", harness: "codex", tags: [], startedAt: now, status: "active", recalledMemoryIds: ids, notes: [] }) + "\n", "utf8");

    await store.finishTask({ task: "t", outcome: "done", project: "p", harness: "codex", usedMemoryIds: ids, checkpoint: false });

    const by = Object.fromEntries((await store.list()).map((m) => [m.id, m]));
    assert(by["m-corrected"].archiveCandidate === true && by["m-corrected"].archiveReason === "corrected", "'corrected' must survive a usefulness echo (never auto-cleared).");
    assert(by["m-ambiguous"].archiveCandidate === true && by["m-ambiguous"].archiveReason === "correction-ambiguous", "'correction-ambiguous' must survive the first credited use (N=1).");
    assert(by["m-contra2"].archiveCandidate === false && by["m-contra2"].archiveReason === "", "'contradicted' clears once proven useful more than once (N>1).");
    assert(by["m-plain"].archiveCandidate === false && by["m-plain"].usefulness === 1, "A normal memory is still credited and stays unflagged.");
  });

  await stepAsync("A3-T08: correctionNote renders on formatMemory, recall injection, and mirror frontmatter (append-visible)", async () => {
    const { formatMemory } = await import(pathToFileURL(join(root, "dist", "text.js")));
    const { buildRecallInjection } = await import(pathToFileURL(join(root, "dist", "checkpoints.js")));
    const { writeRepoMemoryNote } = await import(pathToFileURL(join(root, "dist", "integrations.js")));

    // Two appended corrections (store joins with \n) — both must remain visible after one-lining.
    const note = "Hook preference is now unclear.\nActually it prefers ponytails.";
    const mem = { ...memoryTemplate({ id: "m-render", title: "T" }), correctionNote: note };

    const rendered = formatMemory(mem);
    assert(rendered.includes("correction:"), "formatMemory must render a correction line when present.");
    assert(rendered.includes("Hook preference is now unclear.") && rendered.includes("Actually it prefers ponytails."), "Both appended corrections must appear (a second correction must not erase the first).");
    assert(formatMemory(memoryTemplate({ id: "no-corr" })).includes("correction:") === false, "No correction line when correctionNote is absent.");

    const meta = { cwd: "/repos/x", receivedAt: "2026-06-30T00:00:00.000Z", dataDir: "/tmp/x", nonce: "n1" };
    const injected = buildRecallInjection([{ id: "m-render", title: "T", summary: "s", correctionNote: note }], meta).contextFile;
    assert(injected.includes("correction:") && injected.includes("Actually it prefers ponytails."), "buildRecallInjection must render the correction annotation.");
    assert(buildRecallInjection([{ id: "x", title: "T", summary: "s" }], meta).contextFile.includes("correction:") === false, "Recall injection stays byte-identical (no correction line) when absent.");

    const repoDir = mkdtempSync(join(tmpdir(), "verify-offline-a3t08-mirror-"));
    const notePath = await writeRepoMemoryNote({ repoMemoryFolder: ".memory/agent" }, mem, repoDir);
    assert(/^correction: /m.test(readFileSync(notePath, "utf8")), "Mirror note frontmatter must carry a correction line.");
  });

  await stepAsync("R15-E1 label export join: hit/miss/outcome/veto, normalization, fail-open", async () => {
    const { joinLabels, LABEL_FORMAT } = await import(pathToFileURL(join(root, "dist", "label-export.js")));
    const { projectKey, normalizeKnPath } = await import(pathToFileURL(join(root, "dist", "knowledge.js")));

    const events = [
      // C1: served m1 + kn:a; injected same; sessionId-keyed success outcome.
      { id: "e1", event: "McpRecall", tool: "knowledge-recall", cwd: "/repo/wt", harness: "codex", returnedMemoryIds: ["m1", "kn:docs/knowledge/a.md"], scores: [0.8, 0.7] },
      { id: "e2", event: "MemoryInjection", cwd: "/repo/wt", injectedMemoryIds: ["m1", "kn:docs/knowledge/a.md"], echoNonce: "aaaaaaaa", sessionId: "s1" },
      // C2: served m2; injected same; recallPointer-keyed ERROR outcome (E3 veto).
      { id: "e3", event: "McpRecall", tool: "recall", cwd: "/repo/e", returnedMemoryIds: ["m2"], scores: [0.5] },
      { id: "e4", event: "MemoryInjection", cwd: "/repo/e", injectedMemoryIds: ["m2"], echoNonce: "bbbbbbbb", sessionId: "s2" },
      // C3: zero-hit call (nothing served ⇒ no injection). nonce stays null.
      { id: "e5", event: "McpRecall", tool: "self_reflect", cwd: "/repo/wt", returnedMemoryIds: [], scores: [] },
      // Fail-open: a McpRecall with a non-array returnedMemoryIds is skipped, not fatal.
      { id: "e6", event: "McpRecall", tool: "recall", returnedMemoryIds: "oops" },
      // Archive-dup of C1's McpRecall (same id) must NOT create a second call — deduped upstream, but
      // joinLabels sees deduped input; here we prove the spine keys one call per McpRecall event.
    ];
    const checkpoints = [
      // session_id (Claude's canonical spelling) must bind the rung-2 outcome, not just sessionId.
      { id: "c1", reason: "hook_stop", payload: { session_id: "s1", sessionOutcome: "success" } },
      { id: "c2", reason: "hook_stop", payload: { recallPointer: "Memory context: /x/context/bbbbbbbb.md — read it", sessionOutcome: "error" } },
    ];
    const echoes = new Map([
      // backslash + case variant of a.md → hit; b.md is an unserved kn: miss; m9 is an unserved
      // PERSONAL echo — no miss channel, so it must be dropped (not labeled miss).
      ["aaaaaaaa", ["m1", "kn:docs\\knowledge\\a.md", "kn:docs/knowledge/b.md", "m9"]],
      ["bbbbbbbb", ["m2"]],
    ]);

    const art = joinLabels({ events, checkpoints, echoes });
    assert(art.format === LABEL_FORMAT, "artifact carries the MM-owned format tag.");
    assert(art.limits.length > 0 && art.note.includes("R15-E1"), "artifact self-documents note + pinned limits.");
    assert(art.calls.length === 3, `three real recall calls (got ${art.calls.length}).`);
    assert(art.skipped.some((s) => s.count === 1), "the non-array McpRecall is skipped with a note.");
    // Binding coverage: 3 spine McpRecall calls, 2 injections, both bound to a scored McpRecall.
    assert(
      art.binding.mcpRecalls === 3 && art.binding.memoryInjections === 2 && art.binding.bound === 2 && art.binding.unbound === 0,
      `binding coverage counts spine/injection/bound/unbound (got ${JSON.stringify(art.binding)}).`,
    );

    // Regression — stale-install: MemoryInjection events with NO matching McpRecall (the serving hook
    // logs injections but no scored recall) must be counted as UNBOUND, never silently dropped. This is
    // the signal that distinguishes effectiveSample=0-because-stale-install from 0-because-no-data.
    const stale = joinLabels({
      events: [
        { id: "s1", event: "MemoryInjection", cwd: "/r", injectedMemoryIds: ["m"], echoNonce: "orphan1x" },
        { id: "s2", event: "MemoryInjection", cwd: "/r", injectedMemoryIds: ["m2"], echoNonce: "orphan2x" },
      ],
      checkpoints: [],
      echoes: new Map(),
    });
    assert(stale.calls.length === 0, "no spine McpRecall → no calls, but injections are not lost.");
    assert(
      stale.binding.mcpRecalls === 0 && stale.binding.memoryInjections === 2 && stale.binding.bound === 0 && stale.binding.unbound === 2,
      `orphan injections counted as unbound (stale-install signal), not silently dropped (got ${JSON.stringify(stale.binding)}).`,
    );

    const c1 = art.calls[0];
    assert(c1.nonce === "aaaaaaaa" && c1.sessionId === "s1", "C1 bound its injection nonce + sessionId.");
    assert(c1.project === projectKey("/repo/wt"), "C1 project is the K3-normalized cwd key.");
    assert(c1.served.length === 2 && c1.served[0].rank === 0 && c1.served[0].score === 0.8 && c1.served[1].rank === 1, "C1 served carries rank + score.");
    assert(c1.outcome === "success" && c1.vetoed === false, "C1 outcome bound by sessionId, not vetoed.");
    const labelOf = (call, id) => call.echoed.find((e) => e.id === id)?.label;
    assert(labelOf(c1, "m1") === "hit", "C1 echoed memory m1 → hit.");
    assert(labelOf(c1, `kn:${normalizeKnPath("docs\\knowledge\\a.md")}`) === "hit", "C1 backslash/case kn: echo normalizes to a hit.");
    assert(labelOf(c1, "kn:docs/knowledge/b.md") === "miss", "C1 unserved kn: echo → miss.");
    assert(labelOf(c1, "m9") === undefined, "C1 unserved PERSONAL echo is dropped (no miss channel).");

    const c2 = art.calls[1];
    assert(c2.nonce === "bbbbbbbb" && c2.outcome === "error" && c2.vetoed === true, "C2 bound by recallPointer nonce; error → vetoed.");
    assert(labelOf(c2, "m2") === "vetoed", "E3: a vetoed session's echo carries no hit/miss, labeled vetoed.");

    const c3 = art.calls[2];
    assert(c3.served.length === 0 && c3.nonce === null && c3.echoed.length === 0 && c3.outcome === null, "C3 zero-hit call: no served, no nonce, no outcome.");

    // Regression: two serial recalls of the SAME ids on one cwd must each keep their OWN injection
    // nonce — a later call must not steal the earlier injection's nonce (log-ordered single pass).
    const dup = joinLabels({
      events: [
        { id: "d1", event: "McpRecall", cwd: "/r", returnedMemoryIds: ["m"], scores: [0.9] },
        { id: "d2", event: "MemoryInjection", cwd: "/r", injectedMemoryIds: ["m"], echoNonce: "nonce1a1" },
        { id: "d3", event: "McpRecall", cwd: "/r", returnedMemoryIds: ["m"], scores: [0.9] },
        { id: "d4", event: "MemoryInjection", cwd: "/r", injectedMemoryIds: ["m"], echoNonce: "nonce2b2" },
      ],
      checkpoints: [],
      echoes: new Map(),
    });
    assert(dup.calls[0].nonce === "nonce1a1" && dup.calls[1].nonce === "nonce2b2", "each same-ids call binds its own injection nonce, in order.");

    // Never throws on empty/garbage input.
    const empty = joinLabels({ events: [], checkpoints: [], echoes: new Map() });
    assert(empty.calls.length === 0 && empty.format === LABEL_FORMAT, "empty input yields a valid empty artifact.");
  });

  await stepAsync("R15-E2 replay eval: identity pin, variant scoring, segmentation, sample gate", async () => {
    const { runReplay } = await import(pathToFileURL(join(root, "dist", "replay.js")));

    // Corpus snapshot: m1 high-importance (boost 1.1), m2 medium (boost 1.0). kn: docs are absent
    // (boost 1) — the boost cancels at the incumbent so identity is unaffected.
    const corpus = new Map([
      ["m1", { importance: "high", usefulness: 0, archiveCandidate: false }],
      ["m2", { importance: "medium", usefulness: 0, archiveCandidate: false }],
    ]);
    const incumbent = { boostWeight: 1, topK: 5, minScore: 0.25, embeddingSource: "body" };

    // Logged pool: rankScore = cosine × boost. m1 cosine 0.6×1.1 = 0.66, m2 cosine 0.62×1.0 = 0.62 —
    // so the log served m1 then m2 (boost lifted the less-relevant m1 above m2). m1 is the echoed HIT.
    const artifact = {
      format: "mm-recall-labels",
      version: 1,
      note: "",
      limits: [],
      calls: [
        {
          receivedAt: "2026-07-05T10:00:00Z", // pre-M129
          nonce: "p",
          served: [{ id: "m1", rank: 0, score: 0.66 }, { id: "m2", rank: 1, score: 0.62 }],
          echoed: [{ id: "m1", label: "hit" }],
          outcome: "success",
          vetoed: false,
        },
        {
          receivedAt: "2026-07-07T10:00:00Z", // post-M129
          nonce: "q",
          served: [{ id: "m1", rank: 0, score: 0.66 }, { id: "m2", rank: 1, score: 0.62 }],
          echoed: [{ id: "m1", label: "hit" }, { id: "kn:docs/knowledge/x.md", label: "miss" }],
          outcome: "success",
          vetoed: false,
        },
      ],
      skipped: [],
    };

    // Boost-OFF variant: rank by raw cosine → m2 (0.62) overtakes m1 (0.60), so the hit m1 slips to rank 2.
    const boostOff = { boostWeight: 0, topK: 5, minScore: 0.25, embeddingSource: "body" };
    const r = runReplay({ artifact, corpus, variant: boostOff, incumbent, options: { minSample: 1 } });

    // Identity pin: incumbent replay reproduces the logged order (boost cancels, drift-immune).
    assert(r.identityOk === true && r.identityMismatches.length === 0, "incumbent replay reproduces the logged rankings (identity pin).");
    assert(r.limits.some((l) => l.includes("Would-have-served")) && r.limits.some((l) => l.includes("method-level")), "report pins the off-policy + method-level limits.");

    const pre = r.segments.find((s) => s.segment === "pre-M129");
    const post = r.segments.find((s) => s.segment === "post-M129");
    // Segmentation: one call each side of the M129 cutoff.
    assert(pre.calls === 1 && post.calls === 1, "calls segment pre/post-M129 by receivedAt.");
    // Variant scoring: boost-off demotes the hit m1 from rank 1 (RR 1) to rank 2 (RR 0.5).
    assert(Math.abs(pre.hitMRRIncumbent - 1) < 1e-9, "incumbent hit MRR is 1 (hit served first).");
    assert(Math.abs(pre.hitMRR - 0.5) < 1e-9, "boost-off variant demotes the hit to MRR 0.5.");
    assert(pre.hitsRetained === 1 && pre.displacedHits === 0, "the hit stays in top-k (5), so not displaced.");
    // Sample gate: minSample 1 clears; misses honest count with null (non-replayable) coverage.
    assert(pre.sufficient === true && pre.effectiveSample === 1, "sample gate clears at minSample 1.");
    assert(post.misses === 1 && post.missCoverage === null, "miss count is honest; would-have-served coverage is null.");

    // Displacement: a smaller top-k drops the boost-off-demoted hit out of the served set entirely.
    const drop = runReplay({ artifact, corpus, variant: { boostWeight: 0, topK: 1, minScore: 0.25, embeddingSource: "body" }, incumbent, options: { minSample: 1 } });
    const dropPre = drop.segments.find((s) => s.segment === "pre-M129");
    assert(dropPre.displacedHits === 1 && dropPre.hitsRetained === 0 && dropPre.servedItems === 1, "top-k=1 displaces the demoted hit (served 1 item).");

    // Sample gate fails at the default (10) minSample with only one echoed call per segment.
    const thin = runReplay({ artifact, corpus, variant: incumbent, incumbent });
    assert(thin.segments.every((s) => s.sufficient === false), "default minSample (10) reports insufficient sample honestly.");

    // Identity FIRES: a log whose served order contradicts its own rankScores (b 0.8 above a 0.5 but
    // served a,b) cannot be reproduced — the pin must catch it, or no variant score is trustworthy.
    const bad = runReplay({
      artifact: {
        format: "mm-recall-labels", version: 1, note: "", limits: [], skipped: [],
        calls: [{ receivedAt: "2026-07-07T00:00:00Z", nonce: "z", served: [{ id: "a", rank: 0, score: 0.5 }, { id: "b", rank: 1, score: 0.8 }], echoed: [], outcome: null, vetoed: false }],
      },
      corpus: new Map([["a", { importance: "medium", usefulness: 0, archiveCandidate: false }], ["b", { importance: "medium", usefulness: 0, archiveCandidate: false }]]),
      variant: incumbent, incumbent,
    });
    assert(bad.identityOk === false && bad.identityMismatches.length === 1, "identity pin fires on a log that contradicts its own rankScores.");
  });

  await stepAsync("R15-E3 proposal doc: scored / insufficient / identity-fail branches, propose-only shape", async () => {
    const { runReplay } = await import(pathToFileURL(join(root, "dist", "replay.js")));
    const { buildProposalDoc, BOOST_SWEEP } = await import(pathToFileURL(join(root, "dist", "propose.js")));

    const corpus = new Map([
      ["m1", { importance: "high", usefulness: 0, archiveCandidate: false }],
      ["m2", { importance: "medium", usefulness: 0, archiveCandidate: false }],
    ]);
    const incumbent = { boostWeight: 1, topK: 5, minScore: 0.25, embeddingSource: "body" };
    // 12 post-M129 calls (clears default minSample 10) where boost lifted the hit m1 above m2. So the
    // incumbent hit MRR is 1 and boost-OFF (weight 0) demotes m1 to MRR 0.5 — a scored round where the
    // incumbent is NOT beaten (higher boost only preserves the already-first hit).
    const calls = Array.from({ length: 12 }, (_, i) => ({
      receivedAt: `2026-07-07T00:00:${String(i).padStart(2, "0")}Z`,
      nonce: `n${i}`,
      served: [{ id: "m1", rank: 0, score: 0.66 }, { id: "m2", rank: 1, score: 0.62 }],
      echoed: [{ id: "m1", label: "hit" }],
      outcome: "success",
      vetoed: false,
    }));
    const artifact = { format: "mm-recall-labels", version: 1, note: "", limits: ["off-policy limit"], skipped: [], generatedAt: "2026-07-07T12:00:00Z", calls };

    const variants = [incumbent, ...BOOST_SWEEP.map((w) => ({ ...incumbent, boostWeight: w }))];
    const reports = variants.map((variant) => runReplay({ artifact, corpus, variant, incumbent }));
    const binding = { mcpRecalls: 12, memoryInjections: 12, bound: 12, unbound: 0 };
    const doc = buildProposalDoc({ reports, generatedAt: "2026-07-07T12:00:00Z", binding });
    // Binding coverage is surfaced so a reader can tell a scored round apart from a starved one.
    assert(doc.includes("Binding coverage") && doc.includes("bound") && doc.includes("unbound"), "doc surfaces McpRecall↔MemoryInjection binding coverage.");

    // Propose-only shape: status: pending frontmatter + the M139 §Scope 2 convention.
    assert(doc.startsWith("---\nstatus: pending\n"), "proposal frontmatter is status: pending (human-gated).");
    assert(doc.includes("milestone: R15-E3") && doc.includes("Propose-only"), "doc pins the R15-E3 milestone and propose-only stance.");
    assert(doc.includes("Identity check") && doc.includes("**PASS**"), "doc reports the identity check (PASS here).");
    // Scored branch: a variant-scores table over the sufficient post-M129 segment, with the boost sweep.
    assert(doc.includes("## Variant scores (segment: post-M129)"), "scored branch renders the variant table on the sufficient segment.");
    assert(doc.includes("(incumbent)"), "the incumbent row is labelled.");
    // No variant strictly beats the incumbent here → recommendation keeps the incumbent, and it ALWAYS
    // pins the non-replayable miss limit (the R11 lever the human gate must weigh).
    assert(doc.includes("keeping the incumbent boost"), "no-improvement round recommends the incumbent.");
    assert(doc.includes("missCoverage") && doc.includes("online A/B"), "recommendation defers the non-replayable miss question to the human gate.");

    // Insufficient branch: one thin call → no segment clears the default sample gate → honest report.
    const thin = { ...artifact, calls: [calls[0]] };
    const thinReports = variants.map((variant) => runReplay({ artifact: thin, corpus, variant, incumbent }));
    const thinDoc = buildProposalDoc({ reports: thinReports, generatedAt: "2026-07-07T12:00:00Z", binding });
    assert(thinDoc.startsWith("---\nstatus: pending\n") && thinDoc.includes("INSUFFICIENT SAMPLE"), "thin sample → honest insufficient-sample report (still status: pending).");
    assert(!thinDoc.includes("## Variant scores"), "insufficient round emits no scored table.");
    // A thin-but-bound round is a genuine data shortage, NOT a stale install.
    assert(!thinDoc.includes("STALE-INSTALL"), "bound-but-thin sample is not flagged as stale-install.");

    // Stale-install branch: many injections, ZERO bound to a scored McpRecall → effectiveSample=0 is a
    // serving-hook starvation (no scores logged), not a data shortage. The report must SAY SO and point
    // to the operator fix, distinctly from a genuine insufficient-sample round.
    const staleBinding = { mcpRecalls: 0, memoryInjections: 628, bound: 0, unbound: 628 };
    const staleDoc = buildProposalDoc({ reports: thinReports, generatedAt: "2026-07-07T12:00:00Z", binding: staleBinding });
    assert(staleDoc.includes("INSUFFICIENT SAMPLE") && staleDoc.includes("STALE-INSTALL"), "all-unbound round is flagged as stale-install, not a plain data shortage.");
    assert(staleDoc.includes("recall-label-export-starved-by-stale-installed-hook"), "stale-install branch points to the operator fix (installer re-copy).");

    // Binding failure ≠ stale install: scored McpRecall present but all injections unbound (torn log /
    // key mismatch) must NOT be misdiagnosed as a stale hook, or the operator gets the wrong fix.
    const unboundScored = { mcpRecalls: 12, memoryInjections: 12, bound: 0, unbound: 12 };
    const unboundDoc = buildProposalDoc({ reports: thinReports, generatedAt: "2026-07-07T12:00:00Z", binding: unboundScored });
    assert(unboundDoc.includes("INSUFFICIENT SAMPLE") && !unboundDoc.includes("STALE-INSTALL"), "all-unbound WITH scored McpRecall is a binding failure, not stale-install.");

    // Fail-open: an old artifact with no binding block still renders (coverage section simply omitted).
    const noBindingDoc = buildProposalDoc({ reports: thinReports, generatedAt: "2026-07-07T12:00:00Z" });
    assert(noBindingDoc.includes("INSUFFICIENT SAMPLE") && !noBindingDoc.includes("Binding coverage"), "missing binding block is fail-open (section omitted).");

    // Identity-fail branch: a log contradicting its own rankScores → DO NOT ADOPT, no variant score.
    const badArtifact = { format: "mm-recall-labels", version: 1, note: "", limits: ["off-policy limit"], skipped: [], generatedAt: "2026-07-07T12:00:00Z",
      calls: [{ receivedAt: "2026-07-07T00:00:00Z", nonce: "z", served: [{ id: "m2", rank: 0, score: 0.5 }, { id: "m1", rank: 1, score: 0.8 }], echoed: [], outcome: null, vetoed: false }] };
    const badReports = variants.map((variant) => runReplay({ artifact: badArtifact, corpus, variant, incumbent }));
    const badDoc = buildProposalDoc({ reports: badReports, generatedAt: "2026-07-07T12:00:00Z" });
    assert(badDoc.includes("DO NOT ADOPT") && badDoc.includes("**FAIL**"), "identity fail → DO NOT ADOPT report.");
    assert(!badDoc.includes("## Variant scores"), "untrustworthy round emits no scored table.");
  });}
