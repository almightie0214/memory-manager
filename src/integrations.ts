import { mkdir, open, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { AppConfig } from "./config.js";
import type { AgentMemory } from "./types.js";
import { compactLine, slugify, yamlScalar } from "./text.js";
import { buildMemoryGraph } from "./graph.js";

// A4-T09: mirror the store's S1 temp+rename+fsync so a crash leaves either the old or the new
// mirror/graph file intact — never torn JSON/markdown that external Graphify or Obsidian would
// choke on. Retry EPERM/EACCES at the rename boundary for Windows same-target rename races
// ([[windows-concurrent-rename-needs-retry]]); do not rm the target first.
async function atomicWriteFile(path: string, contents: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, path);
        break;
      } catch (error: any) {
        if (!["EACCES", "EPERM"].includes(error?.code) || attempt >= 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

// A4-T09: a short stable disambiguator (last 6 chars of the memory id) keeps same-day same-title
// (and all non-ASCII) titles from overwriting each other, while staying a deterministic per-memory
// path so rewriteMirrorNotes keeps hitting the same file.
function mirrorFilename(memory: AgentMemory): string {
  return `${memory.occurredAt.slice(0, 10)}-${slugify(memory.title)}-${memory.id.slice(-6)}.md`;
}

export async function writeObsidianNote(config: AppConfig, memory: AgentMemory): Promise<string | undefined> {
  if (!config.obsidianVault) return undefined;

  const folderPath = join(config.obsidianVault, config.obsidianFolder);
  await mkdir(folderPath, { recursive: true });

  const path = join(folderPath, mirrorFilename(memory));
  // A4-T09: hyphenate whitespace inside a tag so a multi-word tag stays one Obsidian inline tag
  // instead of splitting the `#tag` line.
  const tags = ["self-improvement", memory.kind, ...memory.tags].map((tag) => `#${tag.replace(/\s+/g, "-")}`).join(" ");

  const body = [
    "---",
    // R18-T09 (P10): every scalar goes through yamlScalar so caller-controlled values (project,
    // harness, source, correction) cannot forge frontmatter lines or break the note structure.
    `id: ${yamlScalar(memory.id)}`,
    `project: ${yamlScalar(memory.project)}`,
    `harness: ${yamlScalar(memory.harness)}`,
    `kind: ${yamlScalar(memory.kind)}`,
    `state: ${yamlScalar(memory.state)}`,
    `importance: ${yamlScalar(memory.importance)}`,
    `usefulness: ${yamlScalar(memory.usefulness)}`,
    `archiveCandidate: ${yamlScalar(memory.archiveCandidate)}`,
    // A3-T08: mirror the correction annotation so the flag is visible in the note frontmatter too
    // (compactLine keeps the existing one-line/240 rendering; yamlScalar keeps it one YAML scalar).
    ...(memory.correctionNote ? [`correction: ${yamlScalar(compactLine(memory.correctionNote))}`] : []),
    `occurredAt: ${yamlScalar(memory.occurredAt)}`,
    `source: ${yamlScalar(memory.source)}`,
    "---",
    "",
    `# ${compactLine(memory.title)}`,
    "",
    tags,
    "",
    "## Summary",
    memory.summary,
    "",
    "## Content",
    memory.content,
    "",
    "## Lesson",
    memory.lesson,
    "",
    "## Action",
    memory.action,
    "",
    "## Context",
    memory.context,
    "",
    // R18-T09 (P10): body link targets are one-lined too — a newline in project/harness would
    // otherwise start a forged line (broken markdown either way).
    "## Links",
    `- [[${compactLine(memory.project)}]]`,
    `- [[${compactLine(memory.harness)}]]`
  ].join("\n");

  await atomicWriteFile(path, body);
  return path;
}

// A7-T02: the repo note path is a pure function of repoDir + the memory's occurredAt/title/id, so
// remember() can compute it before the store append and bake it into the record — no second locked
// rewrite to patch it in afterwards.
export function repoMemoryNotePath(config: AppConfig, memory: AgentMemory, repoDir?: string): string | undefined {
  if (!repoDir) return undefined;
  return join(repoDir, config.repoMemoryFolder, mirrorFilename(memory));
}

export async function writeRepoMemoryNote(config: AppConfig, memory: AgentMemory, repoDir?: string): Promise<string | undefined> {
  const path = memory.repoNotePath ?? repoMemoryNotePath(config, memory, repoDir);
  if (!path) return undefined;

  await mkdir(dirname(path), { recursive: true });
  await atomicWriteFile(path, memoryMarkdown(memory));
  return path;
}

// Q4: refresh a memory's mirror notes after its frontmatter fields (state/usefulness/
// archiveCandidate) changed, so the Obsidian and repo mirrors stop drifting from the store (B7).
// Only touches notes that would exist: the repo note when the memory recorded its repoNotePath, and
// the Obsidian note when a vault is configured (writeObsidianNote no-ops otherwise). The repo note
// reuses the stored repoNotePath verbatim, so it always overwrites its original file. The Obsidian
// path is recomputed from mirrorFilename each time, so it is stable across normal refreshes but a
// one-time filename-scheme change (A4-T09's slug + id disambiguator) leaves any pre-existing note
// under the old name orphaned. That is acceptable: the mirror is advisory (memories.jsonl is source
// of truth), so a stale leftover note is drift, not data loss, and the store re-derives the note.
export async function rewriteMirrorNotes(config: AppConfig, memory: AgentMemory): Promise<void> {
  await writeObsidianNote(config, memory);
  if (memory.repoNotePath) {
    // Recreate the folder in case it was removed since the note was first mirrored, so a vanished
    // dir surfaces as drift-prevention rather than a silently-swallowed write failure.
    await mkdir(dirname(memory.repoNotePath), { recursive: true });
    await atomicWriteFile(memory.repoNotePath, memoryMarkdown(memory));
  }
}

function memoryMarkdown(memory: AgentMemory): string {
  const tags = ["agent-memory", memory.kind, ...memory.tags];
  return [
    "---",
    // R18-T09 (P10): same yamlScalar rule as the Obsidian note — see writeObsidianNote.
    `id: ${yamlScalar(memory.id)}`,
    "type: agent-memory",
    `kind: ${yamlScalar(memory.kind)}`,
    `state: ${yamlScalar(memory.state)}`,
    `importance: ${yamlScalar(memory.importance)}`,
    `usefulness: ${yamlScalar(memory.usefulness)}`,
    `archiveCandidate: ${yamlScalar(memory.archiveCandidate)}`,
    // A3-T08: same correction mirror in the repo/graphify note frontmatter.
    ...(memory.correctionNote ? [`correction: ${yamlScalar(compactLine(memory.correctionNote))}`] : []),
    `project: ${yamlScalar(memory.project)}`,
    `harness: ${yamlScalar(memory.harness)}`,
    "tags:",
    ...tags.map((tag) => `  - ${yamlScalar(`graphify/${tag}`)}`),
    "---",
    "",
    `# ${compactLine(memory.title)}`,
    "",
    memory.summary,
    "",
    "## Content",
    memory.content,
    "",
    // A4-T09: mirror the Obsidian note's Lesson field so the repo/graphify note stops dropping it.
    "## Lesson",
    memory.lesson,
    "",
    "## Action",
    memory.action,
    "",
    "## Context",
    memory.context,
    "",
    // R18-T09 (P10): same one-lining for the graphify link targets.
    "## Connections",
    `- [[${compactLine(memory.project)}]] - \`IN_PROJECT\` [EXTRACTED]`,
    `- [[${compactLine(memory.harness)}]] - \`IN_HARNESS\` [EXTRACTED]`,
    `- [[${memory.kind}]] - \`IS_KIND\` [EXTRACTED]`,
    ...memory.tags.map((tag) => `- [[${compactLine(tag)}]] - \`TAGGED\` [EXTRACTED]`),
    ...memory.related.map((id) => `- [[${compactLine(id)}]] - \`RELATED_TO\` [INFERRED]`)
  ].join("\n");
}

// A7-T02: deterministic graph export location, so a no-op tool call can report the path without
// re-serializing the whole store just to return it.
export function graphExportPath(config: AppConfig): string {
  return join(config.graphifyDir, "self-improvement-graph.json");
}

export async function writeGraphifyExport(config: AppConfig, memories: AgentMemory[]): Promise<string> {
  await mkdir(config.graphifyDir, { recursive: true });
  const graphPath = graphExportPath(config);

  await atomicWriteFile(graphPath, JSON.stringify(buildMemoryGraph(memories), null, 2));
  return graphPath;
}
