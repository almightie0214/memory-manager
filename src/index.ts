#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { pathToFileURL } from "node:url";
import { loadConfig, type AppConfig } from "./config.js";
import { MemoryStore } from "./store.js";
import { registerCandidateTools } from "./tools/candidates.js";
import { registerBeginTurnTool, registerRecallTools } from "./tools/context.js";
import {
  registerMemoryCaptureTools,
  registerMemoryDecisionTools,
  registerTaskLifecycleTools
} from "./tools/lifecycle.js";
import { registerMemoryMaintenanceTools } from "./tools/maintenance.js";
import { registerOperationsTools } from "./tools/operations.js";
import { registerSetupTools } from "./tools/setup.js";
import {
  candidateView,
  contextView,
  lifecycleView,
  maintenanceView,
  operationsView,
  setupView,
  type RegistrarRootContext
} from "./tools/registrar-context.js";

export const SERVER_INSTRUCTIONS =
  "Self-improvement memory MCP. Hooks only log events and inject recalled context — they do not manage task sessions. Session lifecycle is the agent's responsibility: call start_task at task start, remember for durable preferences/facts/workflows/decisions/tool notes, and finish_task at task end/failure/interruption (echo usedMemoryIds for usefulness credit). Use recall or begin_turn before risky work.";

export function createMemoryMcp(config: AppConfig): { server: McpServer; store: MemoryStore } {
  const store = new MemoryStore(config);
  const server = new McpServer(
    { name: "self-improvement-memory", version: "0.1.0" },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { logging: {} } }
  );
  const root: RegistrarRootContext = Object.freeze({ server, config, store });
  const setup = setupView(root);
  const context = contextView(root);
  const lifecycle = lifecycleView(root);
  const maintenance = maintenanceView(root);
  const operations = operationsView(root);
  registerSetupTools(setup);
  registerBeginTurnTool(context);
  registerMemoryCaptureTools(lifecycle);
  registerRecallTools(context);
  registerTaskLifecycleTools(lifecycle);
  registerMemoryDecisionTools(lifecycle);
  registerMemoryMaintenanceTools(maintenance);
  registerCandidateTools(candidateView(root));
  registerOperationsTools(operations);
  return { server, store };
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.ollamaHostError) {
    process.stderr.write(`[self-improvement-memory] ${config.ollamaHostError}\n`);
    process.exitCode = 1;
    return;
  }
  const { server } = createMemoryMcp(config);
  await server.connect(new StdioServerTransport());
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) await main();
