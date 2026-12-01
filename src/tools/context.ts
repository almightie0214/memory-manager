import { z } from "zod";
import { compactLine, formatMemory } from "../text.js";
import { memoryKinds, type MemoryKind, type SearchResult } from "../types.js";
import { queryText, shortText, stringList } from "../schemas.js";

import { projectFromCwd } from "../store.js";
import { embeddingActivationError, type ContextRegistrarContext } from "./registrar-context.js";

export function registerBeginTurnTool(context: ContextRegistrarContext): void {
  const { server, store, config } = context;

server.registerTool(
  "begin_turn",
  {
    title: "Begin Turn",
    description: "Retrieve promoted semantic memories, expand related graph memories, and return a concise context block for injection.",
    inputSchema: {
      // R18-T09 (P12): task/project/harness/tags share the memory-input caps — oversized values
      // are MCP validation errors, not truncations. Same for the other four query/session tools.
      task: queryText(),
      cwd: z.string().optional(),
      project: shortText().optional(),
      harness: shortText().optional(),
      tags: stringList().optional(),
      limit: z.number().int().min(1).max(20).optional()
    }
  },
  async ({ task, cwd, project, harness, tags, limit }) => {
    try {
      // P6: drain queued derivation before recalling. T4: bounded by an absolute deadline so one slow
      // extraction (generate + per-candidate embeds) cannot push this tool call past the client timeout.
      await store.drainPending({ deadlineAt: Date.now() + config.drainDeadlineMs });
      // Q6: cwd is a project hint (its basename), used only when no explicit project is given — no
      // longer an accepted-but-ignored parameter. Undefined cwd leaves project unset (no filter).
      const projectHint = project ?? (cwd ? projectFromCwd(cwd) : undefined);
      const semantic = await store.search(task, { project: projectHint, harness, tags, limit: limit ?? 5 });
    const graph = await store.expandRelated(semantic, limit ?? 8);
    const unique = [...new Map([...semantic.map((item) => item.memory), ...graph.map((item) => item.memory)].map((memory) => [memory.id, memory])).values()];
    // F3: register these recalls into any open session so the echoed usedMemoryIds actually credit
    // usefulness (begin_turn creates no session; without this the echo is silently dropped).
    await store.registerRecalls(unique.map((memory) => memory.id), { task, project: projectHint, harness });
    // R8-O1: log what this recall served. A4-T04: cosine-derived rankScore and graph-path score are
    // on different scales, so keep them in separate aligned channels (null where a memory isn't in
    // that channel) instead of overwriting one with the other in a single incomparable array.
    const rankById = new Map<string, number>();
    for (const { memory, rankScore } of semantic) rankById.set(memory.id, rankScore);
    const graphById = new Map<string, number>();
    for (const { memory, score } of graph) graphById.set(memory.id, score);
    await store.logRecall({
      tool: "begin_turn",
      query: task,
      returnedMemoryIds: unique.map((memory) => memory.id),
      scores: unique.map((memory) => rankById.get(memory.id) ?? null),
      graphScores: unique.map((memory) => graphById.get(memory.id) ?? null),
      filters: { project: projectHint, harness, tags },
      harness
    });
    const line = (memory: (typeof unique)[number]) =>
      `- ${compactLine(memory.title)}: ${compactLine(memory.action || memory.lesson || memory.summary)}` +
      // A3-T08: render the correction annotation so a corrected memory is visibly flagged at recall.
      (memory.correctionNote ? ` — correction: ${compactLine(memory.correctionNote)}` : "");
    // A7-T06: each memory belongs to ONE section — a running `seen` set stops the same id from being
    // listed under both (e.g. a critical failure) and gives preference/fact/user kinds their own place
    // instead of burying them in "Maybe Relevant".
    const seen = new Set<string>();
    const section = (predicate: (memory: (typeof unique)[number]) => boolean) => {
      const picked = unique.filter((memory) => !seen.has(memory.id) && predicate(memory)).slice(0, 3);
      picked.forEach((memory) => seen.add(memory.id));
      return picked.map(line).join("\n") || "None.";
    };
    const contextBlock = [
      "# Self-Improvement Context",
      "",
      "## Critical Rules",
      section((memory) => memory.importance === "critical"),
      "",
      "## Relevant Failures",
      section((memory) => memory.kind === "failure"),
      "",
      "## Useful Patterns",
      section((memory) => ["workflow", "pattern", "tool"].includes(memory.kind)),
      "",
      "## Preferences & Facts",
      section((memory) => ["preference", "fact", "user"].includes(memory.kind)),
      "",
      "## Project Notes",
      section((memory) => ["project", "decision"].includes(memory.kind)),
      "",
      "## Maybe Relevant",
      section(() => true),
      "",
      // Q3: surface the recalled ids so the agent can echo the ones it used back to finish_task
      // (usedMemoryIds), the usefulness credit path. Kept as a single compact manifest line.
      "## Recalled Memory IDs",
      unique.length ? unique.map((memory) => memory.id).join(", ") : "None.",
      "Echo the ids you actually used via finish_task usedMemoryIds."
    ].join("\n");

      return {
        content: [{ type: "text", text: contextBlock }]
      };
    } catch (error) {
      return embeddingActivationError(error);
    }
  }
);

}

export function registerRecallTools(context: ContextRegistrarContext): void {
  const { server, store } = context;

  async function searchAndLog(
    tool: string,
    query: string,
    opts: { limit?: number; project?: string; harness?: string; tags?: string[]; kinds?: MemoryKind[] }
  ): Promise<SearchResult[]> {
    const results = await store.search(query, opts);
    await store.logRecall({
      tool,
      query,
      returnedMemoryIds: results.map(({ memory }) => memory.id),
      scores: results.map(({ rankScore }) => rankScore),
      filters: { project: opts.project, harness: opts.harness, tags: opts.tags, kinds: opts.kinds },
      harness: opts.harness
    });
    return results;
  }

server.registerTool(
  "recall",
  {
    title: "Recall",
    description: "Retrieve relevant memories for the current task, decision, user preference, tool behavior, or failure mode.",
    inputSchema: {
      query: queryText().describe("Current task, error, plan, or decision context."),
      limit: z.number().int().min(1).max(20).optional(),
      project: shortText().optional(),
      harness: shortText().optional(),
      tags: stringList().optional().describe("Matched as OR — a memory needs ANY one of these tags, not all."),
      kinds: z.array(z.enum(memoryKinds)).optional()
    }
  },
  async ({ query, limit, project, harness, tags, kinds }) => {
    try {
      // A4-T04: logRecall records the boosted rankScore (the value that ordered the list), not raw cosine.
      const results = await searchAndLog("recall", query, { limit, project, harness, tags, kinds: kinds as MemoryKind[] | undefined });
    // A4-T04: an embedding-model swap silently drops mismatched promoted memories from ranking. Surface
    // the excluded count so an emptied/thinned recall is a visible signal, not a mystery empty store.
    const mismatch = await store.promotedEmbeddingMismatchCount();
    const mismatchNote = mismatch ? `\n\n(${mismatch} promoted memor${mismatch === 1 ? "y" : "ies"} excluded from ranking: embedding-model mismatch — re-embed with the current model.)` : "";
      return {
        content: [
          {
            type: "text",
            text: (results.length
              ? results.map(({ memory, rankScore }) => formatMemory(memory, rankScore)).join("\n\n")
              : "No related self-improvement memories found.") + mismatchNote
          }
        ]
      };
    } catch (error) {
      return embeddingActivationError(error);
    }
  }
);

server.registerTool(
  "search_lessons",
  {
    title: "Search Lessons",
    description: "Backward-compatible alias for recall, restricted to failure/workflow/pattern/insight lesson kinds.",
    inputSchema: {
      query: queryText().describe("Current task, error, plan, or decision context."),
      limit: z.number().int().min(1).max(20).optional(),
      project: shortText().optional(),
      harness: shortText().optional(),
      tags: stringList().optional().describe("Matched as OR — a memory needs ANY one of these tags, not all.")
    }
  },
  async ({ query, limit, project, harness, tags }) => {
    try {
      const lessonKinds: MemoryKind[] = ["failure", "workflow", "pattern", "insight"];
      const results = await searchAndLog("search_lessons", query, { limit, project, harness, tags, kinds: lessonKinds });
      return {
        content: [
          {
            type: "text",
            text: results.length ? results.map(({ memory, rankScore }) => formatMemory(memory, rankScore)).join("\n\n") : "No related lessons found."
          }
        ]
      };
    } catch (error) {
      return embeddingActivationError(error);
    }
  }
);

server.registerTool(
  "self_reflect",
  {
    title: "Self Reflect",
    description: "Return a concise reminder block for an agent before it starts or resumes work.",
    inputSchema: {
      task: queryText().describe("The task the agent is about to do."),
      project: shortText().optional(),
      harness: shortText().optional(),
      tags: stringList().optional(),
      limit: z.number().int().min(1).max(10).optional()
    }
  },
  async ({ task, project, harness, tags, limit }) => {
    try {
      const results = await searchAndLog("self_reflect", task, { limit: limit ?? 5, project, harness, tags });
      const reminders = results.map(({ memory, rankScore }, index) => {
      return `${index + 1}. [${memory.kind}] ${compactLine(memory.title)} (${rankScore.toFixed(3)}): ${compactLine(memory.action || memory.lesson || memory.summary)}`;
    });

      return {
        content: [
          {
            type: "text",
            text: reminders.length
              ? [
                  "Before proceeding, apply these relevant memories:",
                  ...reminders,
                  "",
                  "Make the applicable memory visible in your plan, tool choices, tests, and final verification."
                ].join("\n")
              : "No matching memories found. Proceed normally, and record any durable learning after the task."
          }
        ]
      };
    } catch (error) {
      return embeddingActivationError(error);
    }
  }
);

}
