import { formatMemory } from "../text.js";
import { formatDrainAllReport } from "../store.js";
import type { OperationsRegistrarContext } from "./registrar-context.js";

export function registerOperationsTools(context: OperationsRegistrarContext): void {
  const { server, store, config } = context;

server.registerTool(
  "process_pending",
  {
    title: "Process Pending",
    description: "Drain the lazy derivation pipeline: extract memory candidates from unprocessed checkpoints and scan recent prompts for corrections. Idempotent; progress persists in pipeline-state.json.",
    inputSchema: {}
  },
  async () => {
    // R16-S3: the loop-until-budget-exhausted valve is now drainAll — shared with the dist/drain.js CLI
    // so the drain loop lives in one place. A retryable Ollama outage / lock-held / empty queue stops the
    // loop (budgetExhausted=false); only a budget-limited round with work remaining repeats.
    // T4: the MCP entry is a BOUNDED drain — it must answer before the client's tool timeout, so it
    // passes an absolute deadline and reports honest partial progress (stopReason "deadline"; call again
    // to continue). The dist/drain.js CLI keeps the unbounded full-drain semantics.
    const summary = await store.drainAll({ waitForLock: true, deadlineAt: Date.now() + config.drainDeadlineMs });
    return { content: [{ type: "text", text: formatDrainAllReport(summary) }] };
  }
);

server.registerTool(
  "memory_stats",
  {
    title: "Memory Stats",
    description: "Show storage, embedding, Obsidian, Graphify, and count information.",
    inputSchema: {}
  },
  async () => {
    return {
      content: [{ type: "text", text: JSON.stringify(await store.stats(), null, 2) }]
    };
  }
);

server.registerResource(
  "self-improvement-stats",
  "self-improvement://stats",
  {
    title: "Self Improvement Memory Stats",
    description: "Current memory store statistics.",
    mimeType: "application/json"
  },
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify(await store.stats(), null, 2)
      }
    ]
  })
);

server.registerResource(
  "recent-failure-memories",
  "self-improvement://recent",
  {
    title: "Recent Agent Memories",
    description: "Recent self-improvement memories in Markdown.",
    mimeType: "text/markdown"
  },
  async (uri) => {
    const memories = await store.list(20);
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "text/markdown",
          text: memories.length ? memories.map((memory) => formatMemory(memory)).join("\n\n") : "No memories recorded."
        }
      ]
    };
  }
);
}
