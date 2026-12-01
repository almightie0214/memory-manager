import { z } from "zod";
import { compactLine } from "../text.js";
import {
  downwardTargetStates,
  failureInputSchema,
  finishStatusValues,
  hasFailureContent,
  importanceValues,
  memoryInputSchema,
  queryText,
  shortText,
  stringList
} from "../schemas.js";

import {
  embeddingActivationError,
  notFoundText,
  type LifecycleRegistrarContext
} from "./registrar-context.js";

export function registerMemoryCaptureTools(context: LifecycleRegistrarContext): void {
  const { server, store } = context;

server.registerTool(
  "remember",
  {
    title: "Remember",
    description: "Store a general agent memory: preference, workflow, decision, fact, insight, pattern, tool note, project note, session summary, or failure.",
    inputSchema: memoryInputSchema
  },
  async (input) => {
    try {
      const { memory, obsidianPath, graphPath } = await store.remember(input);
      return {
        content: [
          {
            type: "text",
            text: [
              `Recorded ${memory.kind} memory: ${memory.id}`,
              obsidianPath ? `Obsidian note: ${obsidianPath}` : "Obsidian note: skipped (SELF_IMPROVE_OBSIDIAN_VAULT is not set)",
              `Graphify export: ${graphPath}`
            ].join("\n")
          }
        ]
      };
    } catch (error) {
      return embeddingActivationError(error);
    }
  }
);

server.registerTool(
  "record_failure",
  {
    title: "Record Failure",
    description: "Store a failure, near miss, or repeated mistake as a self-improvement memory. The memory is embedded with local Ollama and exported to Obsidian/Graphify when configured.",
    inputSchema: failureInputSchema
  },
  async (input) => {
    // A7-T05: refuse an empty record_failure so it can't fabricate a placeholder failure memory.
    if (!hasFailureContent(input)) {
      return { content: [{ type: "text", text: "record_failure needs at least one of: title, summary, symptom, or mistake." }], isError: true };
    }
    try {
      const { memory, obsidianPath, graphPath } = await store.record(input);
      return {
        content: [
          {
            type: "text",
            text: [
              `Recorded failure memory: ${memory.id}`,
              obsidianPath ? `Obsidian note: ${obsidianPath}` : "Obsidian note: skipped (SELF_IMPROVE_OBSIDIAN_VAULT is not set)",
              `Graphify export: ${graphPath}`
            ].join("\n")
          }
        ]
      };
    } catch (error) {
      return embeddingActivationError(error);
    }
  }
);

}

export function registerTaskLifecycleTools(context: LifecycleRegistrarContext): void {
  const { server, store } = context;
server.registerTool(
  "start_task",
  {
    title: "Start Task",
    description: "Automation hook for the beginning of a task. Creates a session and returns relevant memories to inject into the agent context.",
    inputSchema: {
      task: queryText(),
      project: shortText().optional(),
      harness: shortText().optional(),
      tags: stringList().optional(),
      limit: z.number().int().min(1).max(20).optional()
    }
  },
  async ({ task, project, harness, tags, limit }) => {
    try {
      const { session, memories } = await store.startTask({ task, project, harness, tags, limit });
      await store.logRecall({
      tool: "start_task",
      query: task,
      returnedMemoryIds: memories.map(({ memory }) => memory.id),
      scores: memories.map(({ rankScore }) => rankScore),
      filters: { project: session.project, harness: session.harness, tags: session.tags },
      sessionId: session.id,
      harness: session.harness
    });
    // Q3: prefix each memory with its id so the agent can echo the ids it used back to
    // finish_task(usedMemoryIds) — the usefulness credit path against this session's recalled set.
    const reminderText = memories.length
      ? memories.map(({ memory, rankScore }, index) => `${index + 1}. ${memory.id} [${memory.kind}] ${compactLine(memory.title)} (${rankScore.toFixed(3)}): ${compactLine(memory.action || memory.lesson || memory.summary)}`).join("\n")
      : "No relevant memories found.";
      return {
        content: [
          {
            type: "text",
            text: [`Session: ${session.id}`, "Relevant memories:", reminderText, "", "Echo the ids you actually used via finish_task usedMemoryIds.", "Automation contract: call finish_task when the task ends, fails, or is interrupted."].join("\n")
          }
        ]
      };
    } catch (error) {
      return embeddingActivationError(error);
    }
  }
);

server.registerTool(
  "finish_task",
  {
    title: "Finish Task",
    description: "Automation hook for the end of a task. Updates the session and optionally stores the outcome as a new memory.",
    inputSchema: {
      sessionId: z.string().optional(),
      task: z.string().min(1).max(200),
      outcome: z.string().min(1).max(4000),
      project: z.string().optional(),
      harness: z.string().optional(),
      tags: z.array(z.string()).optional(),
      // A7-T05: "active" is gone — a caller-set active status re-opens a half-finished session.
      status: z.enum(finishStatusValues).optional(),
      learned: z.string().max(4000).optional(),
      nextAction: z.string().max(4000).optional(),
      importance: z.enum(importanceValues).optional(),
      usedMemoryIds: z.array(z.string()).optional()
    }
  },
  async (input) => {
    const { memory, session, graphPath, alreadyFinished, ambiguous, credited, echoed } = await store.finishTask(input);
    // A3-T10: report the session outcome honestly. Ambiguous (multiple active, no sessionId) and
    // already-finished both mean nothing was recorded — say so instead of a false "Updated session".
    const sessionLine = ambiguous
      ? "Multiple active sessions match; pass sessionId to finish a specific one — nothing recorded."
      : alreadyFinished && session
        ? `Session ${session.id} was already ${session.status}; nothing recorded — start_task first for a new task.`
        : session
          ? `Updated session: ${session.id}`
          : "No matching session found; outcome still processed.";
    return {
      content: [
        {
          type: "text",
          text: [
            sessionLine,
            // A7-T06: report how many echoed usedMemoryIds actually earned usefulness credit, so an echo
            // that silently misses (id not recalled by this session) is visible instead of assumed landed.
            echoed ? `Usefulness credited: ${credited} of ${echoed} echoed id(s).` : "",
            memory ? `Recorded outcome memory: ${memory.id}` : "No durable memory recorded because learned/nextAction/status=failed was not provided.",
            `Graphify export: ${graphPath}`
          ].filter(Boolean).join("\n")
        }
      ]
    };
  }
);

}

export function registerMemoryDecisionTools(context: LifecycleRegistrarContext): void {
  const { server, store } = context;

server.registerTool(
  "validate_memory",
  {
    title: "Validate Memory",
    description: "Mark a candidate memory as validated after evidence review. Validated memories are still not recalled until promoted.",
    inputSchema: {
      id: z.string().min(1),
      reason: z.string().min(1).describe("Why this memory is durable enough to keep.")
    }
  },
  async ({ id, reason }) => {
    const { memory, graphPath } = await store.transitionMemory(id, "validated", reason);
    // A7-T05: not-found is an error, not success-shaped text — consistent with invalid-transition
    // failures (which already surface as MCP errors).
    if (!memory) return { content: [{ type: "text", text: notFoundText(id) }], isError: true };
    return {
      content: [
        {
          type: "text",
          text: [`Validated memory: ${memory.id}`, `Graphify export: ${graphPath}`].join("\n")
        }
      ]
    };
  }
);

server.registerTool(
  "promote_memory",
  {
    title: "Promote Memory",
    description: "Explicitly promote a validated memory into recall/injection eligibility.",
    inputSchema: {
      id: z.string().min(1),
      reason: z.string().min(1).describe("Why this memory is validated enough to affect future agent behavior.")
    }
  },
  async ({ id, reason }) => {
    const { memory, graphPath } = await store.transitionMemory(id, "promoted", reason);
    if (!memory) return { content: [{ type: "text", text: notFoundText(id) }], isError: true };
    return {
      content: [
        {
          type: "text",
          text: [`Promoted memory: ${memory.id}`, `Graphify export: ${graphPath}`].join("\n")
        }
      ]
    };
  }
);

server.registerTool(
  "deprecate_memory",
  {
    title: "Deprecate Memory",
    description: "Retire a memory into a downward, terminal state (deprecated or superseded) so it is excluded from recall. Lets a human retire a promoted memory.",
    inputSchema: {
      id: z.string().min(1),
      state: z.enum(downwardTargetStates).optional().describe("Downward target state. Defaults to deprecated."),
      reason: z.string().min(1).describe("Why this memory should be retired.")
    }
  },
  async ({ id, state, reason }) => {
    // store.transitionMemory enforces the allowedTransitions guard (throws on an illegal move) and
    // returns memory=undefined for a missing id, which we surface as isError for consistency.
    const { memory, graphPath } = await store.transitionMemory(id, state ?? "deprecated", reason);
    if (!memory) return { content: [{ type: "text", text: notFoundText(id) }], isError: true };
    return {
      content: [
        {
          type: "text",
          text: [`Retired memory ${memory.id} → ${memory.state}`, `Graphify export: ${graphPath}`].join("\n")
        }
      ]
    };
  }
);

}
