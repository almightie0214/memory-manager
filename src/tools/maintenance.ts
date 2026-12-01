import { z } from "zod";
import { formatMemory } from "../text.js";
import { recordStates } from "../schemas.js";
import type { MaintenanceRegistrarContext } from "./registrar-context.js";

export function registerMemoryMaintenanceTools(context: MaintenanceRegistrarContext): void {
  const { server, store } = context;

server.registerTool(
  "list_recent_memories",
  {
    title: "List Recent Memories",
    description: "List the most recent stored agent memories. Returns memories in every state by default; pass `state` to filter (e.g. candidate/validated/promoted).",
    inputSchema: {
      limit: z.number().int().min(1).max(50).optional(),
      state: z.enum(recordStates).optional().describe("Filter to one lifecycle state. Omitted ⇒ all states.")
    }
  },
  async ({ limit, state }) => {
    // A7-T06: filter by state before the limit slice so a state page isn't thinned by newer other-state rows.
    const memories = (await store.list()).filter((memory) => !state || memory.state === state).slice(0, limit ?? 10);
    return {
      content: [
        {
          type: "text",
          text: memories.length
            ? memories.map((memory) => formatMemory(memory)).join("\n\n")
            : "No memories have been recorded yet."
        }
      ]
    };
  }
);

server.registerTool(
  "list_recent_failures",
  {
    title: "List Recent Failures",
    description: "Backward-compatible view of recent failure memories. Returns every state by default; pass `state` to filter (e.g. promoted).",
    inputSchema: {
      limit: z.number().int().min(1).max(50).optional(),
      state: z.enum(recordStates).optional().describe("Filter to one lifecycle state. Omitted ⇒ all states.")
    }
  },
  async ({ limit, state }) => {
    const memories = (await store.list()).filter((memory) => memory.kind === "failure" && (!state || memory.state === state)).slice(0, limit ?? 10);
    return {
      content: [
        {
          type: "text",
          text: memories.length ? memories.map((memory) => formatMemory(memory)).join("\n\n") : "No failure memories have been recorded yet."
        }
      ]
    };
  }
);

server.registerTool(
  "export_graphify",
  {
    title: "Export Graphify",
    description: "Regenerate the graph JSON export for Graphify or other graph tooling.",
    inputSchema: {}
  },
  async () => {
    const graphPath = await store.exportGraph();
    return {
      content: [{ type: "text", text: `Graphify export written to: ${graphPath}` }]
    };
  }
);

}
