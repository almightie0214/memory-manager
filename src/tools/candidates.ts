import { z } from "zod";
import { formatCandidateReview } from "../text.js";
import { recordStates } from "../schemas.js";

import type { CandidateRegistrarContext } from "./registrar-context.js";

export function registerCandidateTools(context: CandidateRegistrarContext): void {
  const { server, store } = context;
server.registerTool(
  "list_candidates",
  {
    title: "List Candidates",
    description: "Inspect extracted memory candidates and validation records awaiting review.",
    inputSchema: {
      state: z.enum(recordStates).optional(),
      limit: z.number().int().min(1).max(100).optional()
    }
  },
  async ({ state, limit }) => {
    // A7-T05: default the limit (matching list_recent_memories' `?? 10` shape) so an omitted limit
    // returns a bounded page instead of the entire candidates.jsonl.
    const candidates = await store.listCandidates({ state, limit: limit ?? 20 });
    return {
      content: [
        {
          type: "text",
          text: candidates.length ? candidates.map((candidate) => formatCandidateReview(candidate)).join("\n\n") : "No candidates awaiting review."
        }
      ]
    };
  }
);

server.registerTool(
  "accept_candidate",
  {
    title: "Accept Candidate",
    description: "Rescue a gate-failed memory candidate: create a validated memory from it and link it back. Validated memories still require promote_memory before recall.",
    inputSchema: {
      candidateId: z.string().min(1),
      reason: z.string().min(1).describe("Why this candidate is durable enough to keep despite failing the extraction gate.")
    }
  },
  async ({ candidateId, reason }) => {
    const { candidate, memory, graphPath } = await store.acceptCandidate(candidateId, reason);
    // A7-T05: not-found is an error, not success-shaped text. Already-rescued stays a plain note —
    // it is not a failure, the candidate already has its memory.
    if (!candidate) return { content: [{ type: "text", text: `No candidate found: ${candidateId}` }], isError: true };
    if (!memory) {
      return { content: [{ type: "text", text: `Candidate ${candidateId} already has memory ${candidate.memoryId}; nothing to rescue.` }] };
    }
    return {
      content: [
        {
          type: "text",
          text: [
            `Accepted candidate ${candidate.id} → validated memory: ${memory.id}`,
            `Promote it into recall with: promote_memory { "id": "${memory.id}", "reason": "..." }`,
            `Graphify export: ${graphPath}`
          ].join("\n")
        }
      ]
    };
  }
);

server.registerTool(
  "reject_candidate",
  {
    title: "Reject Candidate",
    description: "Retire a gate-failed memory candidate as noise: mark it deprecated (no memory is created) so it rotates out of the review queue. The reason stays on the candidate record as an audit trail.",
    inputSchema: {
      candidateId: z.string().min(1),
      reason: z.string().min(1).describe("Why this candidate is noise / not worth keeping.")
    }
  },
  async ({ candidateId, reason }) => {
    const { candidate } = await store.rejectCandidate(candidateId, reason);
    if (!candidate) return { content: [{ type: "text", text: `No candidate found: ${candidateId}` }], isError: true };
    if (candidate.memoryId) {
      return { content: [{ type: "text", text: `Candidate ${candidateId} is backed by memory ${candidate.memoryId}; retire it with deprecate_memory instead.` }], isError: true };
    }
    return { content: [{ type: "text", text: `Rejected candidate ${candidate.id} → deprecated (reason kept on record; it will rotate to candidates.archive.jsonl on compaction).` }] };
  }
);

}
