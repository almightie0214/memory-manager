import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "../config.js";
import { OllamaError } from "../ollama.js";
import type { MemoryStore } from "../store.js";

export type RegistrarRootContext = Readonly<{
  server: McpServer;
  config: AppConfig;
  store: MemoryStore;
}>;

export type ContextRegistrarContext = Readonly<Pick<RegistrarRootContext, "server" | "config" | "store">>;
export type LifecycleRegistrarContext = Readonly<Pick<RegistrarRootContext, "server" | "store">>;
export type CandidateRegistrarContext = Readonly<Pick<RegistrarRootContext, "server" | "store">>;
export type MaintenanceRegistrarContext = Readonly<Pick<RegistrarRootContext, "server" | "store">>;
export type SetupRegistrarContext = Readonly<Pick<RegistrarRootContext, "server" | "config">>;
export type OperationsRegistrarContext = Readonly<Pick<RegistrarRootContext, "server" | "config" | "store">>;

export function contextView(root: RegistrarRootContext): ContextRegistrarContext {
  return Object.freeze({ server: root.server, config: root.config, store: root.store });
}
export function lifecycleView(root: RegistrarRootContext): LifecycleRegistrarContext {
  return Object.freeze({ server: root.server, store: root.store });
}
export function candidateView(root: RegistrarRootContext): CandidateRegistrarContext {
  return Object.freeze({ server: root.server, store: root.store });
}
export function maintenanceView(root: RegistrarRootContext): MaintenanceRegistrarContext {
  return Object.freeze({ server: root.server, store: root.store });
}
export function setupView(root: RegistrarRootContext): SetupRegistrarContext {
  return Object.freeze({ server: root.server, config: root.config });
}
export function operationsView(root: RegistrarRootContext): OperationsRegistrarContext {
  return Object.freeze({ server: root.server, config: root.config, store: root.store });
}

const EMBEDDING_ACTIVATION_GUIDANCE = [
  "Embedding is unavailable.",
  "To enable all memory features, call enable_local_embedding with consent: true to download the local embedding model.",
  "Alternatively, configure an Ollama or openai embedding provider."
].join(" ");

export function embeddingActivationError(error: unknown): { content: [{ type: "text"; text: string }]; isError: true } {
  if (!(error instanceof OllamaError)) throw error;
  return { content: [{ type: "text", text: EMBEDDING_ACTIVATION_GUIDANCE }], isError: true };
}

export function notFoundText(id: string): string {
  return id.startsWith("candidate-")
    ? `No memory found: ${id}. Candidate ids can't transition directly — rescue it with accept_candidate first, then promote_memory.`
    : `No memory found: ${id}`;
}
