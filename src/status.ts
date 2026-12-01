#!/usr/bin/env node
// R13: read-only live status view for the MM pipeline. A sticky GPU/usage header (ANSI scroll
// region) stays pinned at the top and refreshes ~2s while a merged tail of the store's log files
// scrolls beneath it. Design: docs/design/R13-status-cli.md.
//
// Read-only observer: this CLI never writes a store file, never takes withLock/.drain.lock, never
// triggers drain, never calls the LLM. It reads files directly plus read-only externals (Ollama
// GET /api/ps, nvidia-smi). Every source degrades gracefully — a missing nvidia-smi, an unreachable
// Ollama, or a corrupt store file must never crash the view.
//
// Pure helpers (formatLogLine / deriveBacklog / tailReadStart / assembleHeader) are exported and
// side-effect-free; the live loop only runs when this file is the entry point (see the isMain guard
// at the bottom), so verify:offline can import the helpers without spinning up a terminal.
import { execFile } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, type AppConfig } from "./config.js";
import { providerFor } from "./ollama.js";
import { readSettings } from "./settings.js";
import { projectFromCwd } from "./store.js";
import { fieldText } from "./checkpoints.js";
// T11: the backlog derivation is the shared PipelineSnapshot seam (pipeline.ts) — memory_stats reads
// the same collector, so the two surfaces cannot drift. Re-exported to keep this module's public
// pure-helper path (dist/status.js) stable for verify:offline.
import { collectPipelineSnapshot, type PipelineSnapshot } from "./pipeline.js";
export { deriveBacklog } from "./pipeline.js";

// ── types ──────────────────────────────────────────────────────────────────────────────────────

export type GpuInfo = { util: number; vramUsed: number; vramTotal: number } | null;
export type OllamaModel = { name: string; sizeVram: number; expiresAt?: string };
// `missing`: configured models absent from /api/tags — an empty list means "all present" OR "tags
// unknown" (unreachable), so a warning only ever appears on a confirmed absence, never a false alarm.
// T2: `blocked` = local-only boundary refused the host (no probe was attempted); `remoteOptIn` =
// SELF_IMPROVE_ALLOW_REMOTE_OLLAMA is active, so the header shows that data may leave the machine.
export type OllamaInfo = { reachable: boolean; models: OllamaModel[]; missing: string[]; blocked?: boolean; remoteOptIn?: boolean };
export type PipelineInfo = PipelineSnapshot;

// The three followed log files and their short source tags. Error sources render in red.
const SOURCES = [
  { file: "hook-events.jsonl", tag: "event", error: false },
  { file: "hook-errors.jsonl", tag: "hook-err", error: true },
  { file: "candidate-errors.jsonl", tag: "cand-err", error: true }
] as const;

// ── pure helpers (unit-tested by verify:offline) ─────────────────────────────────────────────────

// Local wall-clock HH:MM:SS from an ISO (UTC) timestamp, or "--:--:--" when absent/invalid. Local
// time is intentional — the viewer reads the display against their own clock, not the stored UTC.
function clock(iso: string | undefined): string {
  if (!iso) return "--:--:--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  return d.toTimeString().slice(0, 8);
}

// Format one raw JSONL record into a single display line. Malformed JSON falls back to a raw
// truncated rendering rather than throwing — a corrupt line must never crash the tail.
export function formatLogLine(raw: string, source: string, color: boolean): string {
  let line: string;
  try {
    const rec = JSON.parse(raw) as Record<string, unknown>;
    const ts = typeof rec.receivedAt === "string" ? rec.receivedAt : typeof rec.occurredAt === "string" ? rec.occurredAt : undefined;
    const kind = str(rec.event) || str(rec.type) || "?";
    const where = shortWhere(str(rec.harness), str(rec.cwd));
    const gist = oneLine(str(rec.message) || payloadGist(rec.payload)).slice(0, 100);
    line = `${clock(ts)} ${source.padEnd(8)} ${kind}${where ? " " + where : ""}${gist ? "  " + gist : ""}`;
  } catch {
    line = `--:--:-- ${source.padEnd(8)} <malformed> ${oneLine(raw).slice(0, 160)}`;
  }
  return color ? `\x1b[31m${line}\x1b[39m` : line;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// harness + last path segment of cwd, e.g. "codex:memory-manager". Either part may be absent. Reuses
// store's projectFromCwd for the leaf so the two never drift (finding: no re-implemented leaf logic).
function shortWhere(harness: string, cwd: string): string {
  const leaf = cwd ? projectFromCwd(cwd) : "";
  if (harness && leaf) return `${harness}:${leaf}`;
  return harness || leaf;
}

// A short gist of an event payload: the user-authored prompt/message, else a compact JSON tail.
function payloadGist(payload: unknown): string {
  if (payload == null) return "";
  if (typeof payload === "string") return payload;
  if (typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    for (const key of ["prompt", "message", "summary", "text", "command"]) {
      // A7-T03: fieldText is the shared {truncated, preview}/string unwrap (checkpoints.ts) — same helper
      // store.ts uses, so the three sanitize-unwrap sites can't drift.
      const v = fieldText(p[key]);
      if (v.trim()) return v;
    }
    try {
      return JSON.stringify(payload);
    } catch {
      return "";
    }
  }
  return String(payload);
}

// Where to start reading a followed file: from the saved offset when it grew or held, but from 0
// when the file shrank — drain's rotatePending rewrites the live file, so a smaller size means the
// old offset now points past real data and must reset (design: polling-tail rotation awareness).
export function tailReadStart(savedOffset: number, currentSize: number): number {
  return currentSize < savedOffset ? 0 : savedOffset;
}

// Assemble the fixed header content lines from already-collected source values. Pure and
// degrade-aware: an absent GPU drops its line entirely; an unreachable Ollama says so.
// `embedProviderStatus` owns settings/environment lookup at the live collection boundary. Keeping
// `assembleHeader` supplied-only preserves its deterministic pure-helper contract for verify:offline.
export type EmbedProviderStatus = "unconfigured" | "local-ready" | "ollama" | "openai";

export function embedProviderStatus(dataDir: string): EmbedProviderStatus {
  const settings = readSettings(dataDir);
  const provider = settings.embedProvider ?? process.env.SELF_IMPROVE_EMBED_PROVIDER?.trim();
  if (provider === "local") return "local-ready";
  if (provider === "openai") return "openai";
  // The default Ollama fallback is an existing configuration. A fresh install has no explicit
  // embedding provider/model selection and should be directed to the consented activation path.
  const explicitlyConfigured = provider === "ollama" || Boolean(settings.embedModel) ||
    Boolean(process.env.SELF_IMPROVE_EMBED_MODEL?.trim()) || Boolean(process.env.OLLAMA_EMBED_MODEL?.trim());
  return explicitlyConfigured ? "ollama" : "unconfigured";
}

export function assembleHeader(gpu: GpuInfo, ollama: OllamaInfo, pipeline: PipelineInfo, timeLabel: string, dataDir: string, eventBacklogWarn = 2000, embedStatus: EmbedProviderStatus = "unconfigured"): string[] {
  const lines = [`MM status  ${timeLabel}  ${dataDir}`];
  if (gpu) lines.push(`GPU ${gpu.util}%  VRAM ${gpu.vramUsed}/${gpu.vramTotal} MiB`);
  lines.push(`embed: ${embedStatus}`);
  lines.push(formatOllama(ollama));
  lines.push(formatPipeline(pipeline, eventBacklogWarn));
  return lines;
}

function formatOllama(ollama: OllamaInfo): string {
  if (ollama.blocked) return "ollama: BLOCKED non-loopback OLLAMA_HOST (opt-in: SELF_IMPROVE_ALLOW_REMOTE_OLLAMA=true)";
  const optIn = ollama.remoteOptIn ? "  [remote opt-in]" : "";
  const warn = (ollama.missing ?? []).length ? `  MODEL MISSING: ${ollama.missing.join(", ")}` : "";
  if (!ollama.reachable) return "ollama: unreachable" + warn + optIn;
  if (ollama.models.length === 0) return "ollama: no models loaded" + warn + optIn;
  const parts = ollama.models.map((m) => {
    const vram = `${Math.round(m.sizeVram / (1024 * 1024))}MiB`;
    const exp = m.expiresAt ? ` exp ${clock(m.expiresAt)}` : "";
    return `${m.name} (${vram}${exp})`;
  });
  return `ollama: ${parts.join(", ")}` + warn + optIn;
}

function formatPipeline(p: PipelineInfo, eventBacklogWarn: number): string {
  const render = (counts: { tag: string; count: number }[]) => counts.map((e) => `${e.count} ${e.tag}`).join(" / ");
  // R20-T01: "err" is FAILURES ONLY so a pile of bookkeeping skips / info notices no longer reads as a
  // health alarm. skip/info/legacy are still surfaced (audit trail, never dropped) as parenthetical
  // sub-counts; legacy (kind-less) rows stay visible while the cap rotates them out of the log.
  const errCounts = p.errorCounts ?? [];
  const err = errCounts.length ? render(errCounts) : "none";
  const skip = render(p.skippedCounts ?? []);
  const info = render(p.infoCounts ?? []);
  const legacy = render(p.legacyCounts ?? []);
  const extra = [skip && `skip ${skip}`, info && `info ${info}`, legacy && `legacy ${legacy}`].filter(Boolean).join(", ");
  // Warning only when the threshold is EXCEEDED (>): at-threshold stays quiet, one over is loud.
  const warn = p.unconsumedEvents > eventBacklogWarn ? `  BACKLOG WARNING: ${p.unconsumedEvents} pending events > ${eventBacklogWarn} — run drain/process_pending` : "";
  return `pipeline: ${p.pendingCheckpoints} ckpt / ${p.unconsumedEvents} ev pending  |  mem promoted ${p.promoted}, candidate ${p.candidate}  |  err ${err}${extra ? ` (${extra})` : ""}${warn}`;
}

// ── source collection (read-only IO) ─────────────────────────────────────────────────────────────

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return ""; // missing/unreadable store file → treated as empty (degrade-graceful).
  }
}

export async function collectGpu(): Promise<GpuInfo> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"],
      { timeout: 2000 },
      (error, stdout) => {
        if (error) return resolve(null); // no nvidia-smi on PATH (ENOENT) or query failed → drop the line.
        const first = stdout.split(/\r?\n/).find((l) => l.trim());
        if (!first) return resolve(null);
        const [util, used, total] = first.split(",").map((n) => Number(n.trim()));
        if (util === undefined || used === undefined || total === undefined) return resolve(null);
        if (![util, used, total].every(Number.isFinite)) return resolve(null);
        resolve({ util, vramUsed: used, vramTotal: total });
      }
    );
  });
}

async function collectOllama(host: string, requiredModels: string[] = []): Promise<OllamaInfo> {
  try {
    // Wrap the body read in the same try so a header-then-stall surfaces as unreachable, not an
    // unhandled TimeoutError (knowledge: abortsignal-timeout-must-wrap-body-read).
    const res = await fetch(`${host}/api/ps`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { reachable: false, models: [], missing: [] };
    const body = (await res.json()) as { models?: Array<Record<string, unknown>> };
    const models = (body.models ?? []).map((m) => ({
      name: str(m.name) || str(m.model) || "?",
      sizeVram: Number(m.size_vram) || 0,
      expiresAt: typeof m.expires_at === "string" ? m.expires_at : undefined
    }));
    return { reachable: true, models, missing: await missingModels(host, requiredModels) };
  } catch {
    return { reachable: false, models: [], missing: [] };
  }
}

// Configured models absent from /api/tags. Mirrors Ollama's own name resolution: a bare name means
// its :latest tag (knowledge: ollama-model-presence-bare-name-is-latest). Any probe failure returns
// [] — an unknown tag set must not raise a false MODEL MISSING warning.
async function missingModels(host: string, required: string[]): Promise<string[]> {
  if (required.length === 0) return [];
  try {
    const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return [];
    const body = (await res.json()) as { models?: Array<Record<string, unknown>> };
    const names = (body.models ?? []).map((m) => str(m.name) || str(m.model)).filter(Boolean);
    return required.filter((model) => {
      const wanted = model.includes(":") ? model : `${model}:latest`;
      return !names.includes(model) && !names.includes(wanted);
    });
  } catch {
    return [];
  }
}

// T2: a blocked host gets NO probe fetch — the boundary applies to every outbound request,
// including this read-only status ping. The result shows the block (or an active opt-in) instead.
// Only models whose role actually runs on Ollama count as required — a role routed to an external
// provider (SELF_IMPROVE_*_PROVIDER=openai) must not raise a false MODEL MISSING against local tags.
// Exported: the dashboard reads the same bounded probe so the two surfaces cannot drift.
export async function collectBoundedOllama(config: AppConfig): Promise<OllamaInfo> {
  const required = [
    providerFor("extract") === "ollama" ? config.extractModel : undefined,
    providerFor("embed") === "ollama" ? config.embedModel : undefined
  ].filter((m): m is string => Boolean(m));
  if (config.ollamaHostError) return { reachable: false, models: [], missing: [], blocked: true };
  const info = await collectOllama(config.ollamaHost, required);
  return config.allowRemoteOllama ? { ...info, remoteOptIn: true } : info;
}

async function collectHeaderLines(config: AppConfig): Promise<string[]> {
  const [gpu, ollama, pipeline] = await Promise.all([collectGpu(), collectBoundedOllama(config), collectPipelineSnapshot(config.dataDir)]);
  return assembleHeader(gpu, ollama, pipeline, clock(new Date().toISOString()), config.dataDir, config.eventBacklogWarn, embedProviderStatus(config.dataDir));
}

// ── tail engine (read-only, polling with rotation reset) ─────────────────────────────────────────

type TailRecord = { ts: string; text: string };

const ROTATION_TAIL = 20; // lines rendered after a rotation reset, matching the seed scrollback depth.

// Read complete lines appended to `path` since `offset`, advancing the offset only to the last
// newline (so a partially-written trailing line is re-read next poll, never rendered half-formed).
async function readNewLines(path: string, offset: number): Promise<{ records: TailRecord[]; offset: number }> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return { records: [], offset: 0 }; // file gone → reset.
  }
  const reset = size < offset; // rotation rewrote the file smaller — the old offset is now stale.
  const start = tailReadStart(offset, size);
  if (size <= start) return { records: [], offset: start };
  let fh;
  try {
    fh = await open(path, "r"); // may race the file being removed just after stat → treat as no new data.
  } catch {
    return { records: [], offset: start };
  }
  try {
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    // Byte-accurate boundary: find the last newline in the raw bytes (0x0A), so the advanced offset
    // is pure byte arithmetic and a trailing partial line is left for the next poll — no re-decode,
    // no risk of drift on multi-byte UTF-8 content.
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl === -1) return { records: [], offset: start }; // no complete line yet.
    let lines = buf
      .subarray(0, lastNl + 1)
      .toString("utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim());
    // After a rotation reset we re-read from byte 0, so cap the render to the newest ~20 lines instead
    // of replaying the whole rewritten log (up to eventLogCap lines). The offset still advances past all
    // consumed bytes, so the skipped older lines are never re-read.
    if (reset) lines = lines.slice(-ROTATION_TAIL);
    const records = lines.map((text) => ({ ts: extractTs(text), text }));
    return { records, offset: start + lastNl + 1 };
  } finally {
    await fh.close();
  }
}

function extractTs(raw: string): string {
  try {
    const rec = JSON.parse(raw) as Record<string, unknown>;
    return str(rec.receivedAt) || str(rec.occurredAt) || "";
  } catch {
    return "";
  }
}

// ── entry point ──────────────────────────────────────────────────────────────────────────────────

export const HEADER_ROWS = 5; // title + optional GPU + embed + Ollama + pipeline; +1 separator rule below.
const SEP_ROW = HEADER_ROWS + 1;
const LOG_TOP = HEADER_ROWS + 2;

async function main(): Promise<void> {
  const config = loadConfig();
  const once = process.argv.includes("--once");
  if (once || !process.stdout.isTTY) {
    await runSnapshot(config);
    return;
  }
  await runLive(config);
}

// Non-TTY / --once: one plain snapshot (header + last ~20 merged log lines), no escape sequences.
async function runSnapshot(config: AppConfig): Promise<void> {
  const header = await collectHeaderLines(config);
  const tail: TailRecord[] = [];
  for (const { file, tag } of SOURCES) {
    const text = await readText(join(config.dataDir, file));
    for (const raw of text.split(/\r?\n/).filter((l) => l.trim()).slice(-20)) {
      tail.push({ ts: extractTs(raw), text: formatLogLine(raw, tag, false) });
    }
  }
  tail.sort((a, b) => a.ts.localeCompare(b.ts));
  const out = [...header, "─".repeat(60), ...tail.slice(-20).map((r) => r.text)].join("\n");
  process.stdout.write(out + "\n");
}

// Live TTY view: sticky header in an ANSI scroll region, merged log tail scrolling beneath it.
async function runLive(config: AppConfig): Promise<void> {
  const w = process.stdout;
  const offsets = new Map<string, number>();
  let cols = w.columns ?? 80;
  let rows = w.rows ?? 24;

  const setRegion = () => {
    rows = w.rows ?? 24;
    cols = w.columns ?? 80;
    if (rows <= LOG_TOP) return; // terminal shorter than the header — an inverted scroll region is invalid, skip it.
    w.write(`\x1b[${LOG_TOP};${rows}r\x1b[${LOG_TOP};1H`); // confine scrolling below the header, park cursor in it.
  };

  const drawHeader = (lines: string[]) => {
    let out = "\x1b[s"; // save cursor (it lives in the log region).
    for (let i = 0; i < HEADER_ROWS; i++) {
      out += `\x1b[${i + 1};1H\x1b[2K` + (lines[i] ?? "").slice(0, cols);
    }
    out += `\x1b[${SEP_ROW};1H\x1b[2K` + "─".repeat(cols);
    out += "\x1b[u"; // restore cursor into the log region.
    w.write(out);
  };

  const cleanup = () => {
    w.write("\x1b[r\x1b[?25h"); // reset scroll region, show cursor.
    w.write(`\x1b[${rows};1H\n`);
  };

  // Seed offsets and render the last ~20 merged lines as scrollback context. One read per file: the
  // offset is the exact byte length of what we consumed, so no append between a stat() and a re-read
  // can duplicate lines into the first poll tick.
  const seed: TailRecord[] = [];
  for (const { file, tag } of SOURCES) {
    const text = await readText(join(config.dataDir, file));
    offsets.set(file, Buffer.byteLength(text, "utf8"));
    for (const raw of text.split(/\r?\n/).filter((l) => l.trim()).slice(-20)) {
      seed.push({ ts: extractTs(raw), text: formatLogLine(raw, tag, isErrorSource(file)) });
    }
  }
  seed.sort((a, b) => a.ts.localeCompare(b.ts));

  // Reset the terminal on every exit path (SIGINT/SIGTERM → process.exit → "exit"; a thrown runLive →
  // main().catch → process.exit(1) → "exit") so the scroll region and cursor are always restored.
  process.on("exit", cleanup);
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  w.on("resize", () => {
    setRegion();
    collectHeaderLines(config).then(drawHeader).catch(() => {}); // a source hiccup must not kill the loop.
  });

  w.write("\x1b[2J\x1b[H\x1b[?25l"); // clear, home, hide cursor.
  setRegion();
  drawHeader(await collectHeaderLines(config));
  for (const r of seed.slice(-20)) w.write(r.text + "\r\n");

  let tick = 0;
  const poll = async () => {
    // Tail every tick (~1s): read appended lines across all sources, merge-sort, write to the region.
    const batch: TailRecord[] = [];
    for (const { file, tag } of SOURCES) {
      const path = join(config.dataDir, file);
      try {
        const { records, offset } = await readNewLines(path, offsets.get(file) ?? 0);
        offsets.set(file, offset);
        for (const rec of records) batch.push({ ts: rec.ts, text: formatLogLine(rec.text, tag, isErrorSource(file)) });
      } catch {
        // A transient read error must not kill the loop; retry next tick.
      }
    }
    batch.sort((a, b) => a.ts.localeCompare(b.ts));
    for (const r of batch) w.write(r.text + "\r\n");

    // Header every other tick (~2s).
    if (tick++ % 2 === 0) drawHeader(await collectHeaderLines(config));
  };

  // Reentrancy guard: a slow tick (nvidia-smi/Ollama probe) must not let the next tick overlap and
  // double-print the tail. .catch swallows a header-refresh rejection so one hiccup never kills the loop.
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    poll()
      .catch(() => {})
      .finally(() => {
        running = false;
      });
  }, 1000);
}

function isErrorSource(file: string): boolean {
  return SOURCES.find((s) => s.file === file)?.error ?? false;
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`status: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
}
