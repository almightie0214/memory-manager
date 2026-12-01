import { z } from "zod";
import { memoryKinds } from "./types.js";
import type { FailureInput } from "./types.js";

// A7-T05: MCP tool input schemas live here (not inlined in index.ts) so verify-offline can parse
// them directly without booting the stdio server — the test seam for the zod-strips-silently
// contract ([[zod-schema-field-removal-silently-strips]]): schema and FailureInput/MemoryInput type
// must stay in lockstep, and only a direct parse test proves an added/removed field takes effect.

export const importanceValues = ["low", "medium", "high", "critical"] as const;
export const recordStates = ["candidate", "validated", "promoted", "deprecated", "superseded"] as const;
// finish_task no longer accepts "active": a caller-set active status re-opens a half-finished
// session. Only terminal statuses are valid inputs (the session starts active on its own).
export const finishStatusValues = ["completed", "failed", "abandoned"] as const;
export const downwardTargetStates = ["deprecated", "superseded"] as const;

// Length bounds keep oversized free text out of embeds, whole-file rewrites, and checkpoints.
// Aligned with sanitize.ts caps (STRING_CAP 4000); content is the one deliberately larger field.
const TITLE_MAX = 200;
const TEXT_MAX = 4000;
const CONTENT_MAX = 16000;
const ARRAY_MAX = 100;

// R18-T09 (P12): exported so the query/session tools (begin_turn, recall, search_lessons,
// self_reflect, start_task) share these exact caps for task/query/project/harness/tags — an
// oversized value is an MCP validation error, never a silent truncate.
export const shortText = () => z.string().max(TITLE_MAX);
const freeText = () => z.string().max(TEXT_MAX);
export const stringList = () => z.array(z.string().max(TITLE_MAX)).max(ARRAY_MAX);
export const queryText = () => z.string().min(1).max(TEXT_MAX);

export const memoryInputSchema = {
  title: z.string().min(1).max(TITLE_MAX).describe("Short title for the memory."),
  summary: freeText().optional().describe("Concise summary of the memory."),
  content: z.string().max(CONTENT_MAX).optional().describe("Full memory content."),
  context: freeText().optional().describe("Relevant task, repo, command, code path, or conversation context."),
  kind: z.enum(memoryKinds).optional().describe("Memory category."),
  lesson: freeText().optional().describe("Reusable lesson inferred from the memory."),
  action: freeText().optional().describe("Concrete future behavior the agent should apply."),
  evidence: freeText().optional().describe("Observed evidence or source detail supporting this memory."),
  related: stringList().optional().describe("Related memory or session IDs."),
  project: shortText().optional().describe("Project or repository name."),
  harness: shortText().optional().describe("Harness or agent surface, such as codex, claude, cursor, or custom."),
  tags: stringList().optional().describe("Topic tags."),
  importance: z.enum(importanceValues).optional(),
  source: freeText().optional().describe("Where this memory came from: transcript URL, issue ID, commit, or note."),
  // occurredAt accepts ISO timestamps with a UTC offset (e.g. 2026-01-01T00:00:00+09:00), which the
  // default z.string().datetime() rejects.
  occurredAt: z.string().datetime({ offset: true }).optional().describe("ISO timestamp for when the memory happened."),
  repoDir: freeText().optional().describe("Repository directory to mirror this memory into .memory/agent for Graphify.")
};

export const failureInputSchema = {
  title: z.string().min(1).max(TITLE_MAX).optional().describe("Short title for the failure or near miss."),
  summary: z.string().min(1).max(TEXT_MAX).optional().describe("Backward-compatible summary."),
  task: freeText().optional(),
  symptom: freeText().optional(),
  rootCause: freeText().optional(),
  failedAssumption: freeText().optional(),
  missingContext: freeText().optional(),
  missingRule: freeText().optional(),
  missingTest: freeText().optional(),
  preventionRule: freeText().optional(),
  verification: freeText().optional(),
  affectedFiles: stringList().optional(),
  context: freeText().optional().describe("Relevant task, repo, command, code path, or conversation context."),
  mistake: freeText().optional().describe("Backward-compatible concrete wrong assumption, action, omission, or behavior."),
  correction: freeText().optional().describe("Backward-compatible correction."),
  prevention: freeText().optional().describe("A reusable guardrail the agent should follow in similar situations."),
  project: shortText().optional().describe("Project or repository name."),
  harness: shortText().optional().describe("Harness or agent surface, such as codex, claude, cursor, or custom."),
  tags: stringList().optional().describe("Topic tags, such as git, tests, mcp, windows, ui."),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  source: freeText().optional().describe("Where this lesson came from: transcript URL, issue ID, commit, or note."),
  occurredAt: z.string().datetime({ offset: true }).optional().describe("ISO timestamp for when the failure happened."),
  // repoDir was silently stripped: FailureInput carries it and store.record forwards it, but the
  // schema omitted it, so zod dropped any caller value ([[zod-schema-field-removal-silently-strips]]).
  repoDir: freeText().optional().describe("Repository directory to mirror this failure into .memory/agent for Graphify.")
};

// Reject an empty record_failure that would otherwise fabricate a placeholder failure memory with
// no real content. At least one substantive field must be present.
export function hasFailureContent(input: FailureInput): boolean {
  return Boolean(input.title || input.summary || input.symptom || input.mistake);
}
