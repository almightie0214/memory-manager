import { readFile, stat } from "node:fs/promises";
import { boostFactor } from "./extraction.js";
import { expandFromGraph } from "./graph.js";
import { cosineSimilarity } from "./math.js";
import { embedText } from "./ollama.js";
import { rankHybrid } from "./retrieval-hybrid.js";
import type { StoreContext } from "./store-context.js";
import { normalizeTags } from "./text.js";
import type { SearchOptions } from "./types.js";
import { type AgentMemory, type GraphExpansion, type SearchResult } from "./types.js";

// Operations borrow only these capabilities; lock scopes stay inside their original bodies.
type Context = Pick<StoreContext, "config" | "list" | "listPromoted" | "memoryPath" | "promotedGenerationPath" | "promotedPath" | "readMemories">;

const EMBED_TEXT_SHAPE = "text-v2";
export function embeddingVersionFor(embedModel: string): string {
  return `${embedModel}#${EMBED_TEXT_SHAPE}`;
}

export async function search(this: Context,
  query: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  // A4-T01: hot path reads the promoted-only sidecar (O(promoted)) instead of the whole store.
  const memories = await this.listPromoted();
  if (memories.length === 0) return [];

  // R11-K2: a caller that already embedded the query (hook serving both corpora) passes it through
  // so one embed call serves memory AND knowledge ranking.
  const queryEmbedding = options.queryEmbedding ?? await embedText(this.config.ollamaHost, this.config.embedModel, query);
  const tags = normalizeTags(options.tags);
  const minScore = options.minScore ?? this.config.minScore;

  // Q1: relevance-first — keep only hits clearing minScore, then order by score × boost so usage
  // signals (importance, usefulness, archive marking) reshuffle within the relevant set instead of
  // dominating it (a high-importance but irrelevant memory can never outrank a filtered-out one).
  const candidates = memories
    // A4-T08: filter on embeddingVersion (model#shape), not model alone — a text-shape bump makes old
    // vectors incomparable even under the same model, so they must drop out of ranking exactly like a
    // model swap does. Version subsumes the model check (version encodes the model).
    .filter((memory) => memory.embeddingVersion === embeddingVersionFor(this.config.embedModel) && memory.embeddingDim === queryEmbedding.length)
    .filter((memory) => !options.project || memory.project === options.project)
    .filter((memory) => !options.harness || memory.harness === options.harness)
    .filter((memory) => !options.kinds?.length || options.kinds.includes(memory.kind))
    // A4-T04: tags match as OR (ANY of the given tags), not AND — 2-3 natural tags under every()
    // silently narrowed recall to zero. No tags ⇒ no tag filter.
    .filter((memory) => tags.length === 0 || tags.some((tag) => memory.tags.includes(tag)))
    // A4-T04: precompute rankScore once (boostFactor was recomputed on every sort comparison) and
    // carry both — score is raw relevance, rankScore is what orders/displays/logs.
    .map((memory) => {
      const score = cosineSimilarity(queryEmbedding, memory.embedding);
      return { memory, score, rankScore: score * boostFactor(memory) };
    })
    .filter((result) => result.score >= minScore);
  return rankHybrid(query, candidates, {
    ...options,
    retrievalMode: options.retrievalMode ?? this.config.retrievalMode,
    rrfK: options.rrfK ?? this.config.retrievalRrfK,
    mmrLambda: options.mmrLambda ?? this.config.retrievalMmrLambda,
    mmrCandidates: options.mmrCandidates ?? this.config.retrievalMmrCandidates,
  });
}

// A4-T04/A4-T08: promoted memories whose embedding VERSION (model#shape) no longer matches config are
// silently dropped from ranking (the version/dim filter in search). Surface the count so a model swap
// OR a text-shape bump that empties recall is visible rather than looking like an empty store — the
// report must track what search actually drops, else a shape bump would empty recall while stats say 0.
export async function promotedEmbeddingMismatchCount(this: Context): Promise<number> {
  return (await this.listPromoted()).filter((memory) => memory.embeddingVersion !== embeddingVersionFor(this.config.embedModel)).length;
}

export async function expandRelated(this: Context, seeds: SearchResult[], limit = 8): Promise<GraphExpansion[]> {
  return expandFromGraph(await this.listPromoted(), seeds, limit);
}

// A4-T01: promoted-row read for the recall hot path. Trust the sidecar only when it provably reflects
// the current memories.jsonl (exists AND mtime >= the store's) — otherwise a missing/stale/half-written
// sidecar falls back to a full parse+filter, so it is a pure perf cache that never changes results.
// stat/read are lock-free (like list()); the sidecar is rewritten atomically under the write lock.
export async function listPromoted(this: Context): Promise<AgentMemory[]> {
  try {
    const generationBefore = JSON.parse(await readFile(this.promotedGenerationPath, "utf8")) as Record<string, unknown>;
    const [sidecar, store] = await Promise.all([
      stat(this.promotedPath),
      stat(this.memoryPath)
    ]);
    // ponytail: mtime-freshness gate. Correct in the normal (non-crash) path since both writes land
    // under the same lock, store first. The generation marker closes the remaining same-tick crash
    // window: source rewrite starts by marking pending and commits only after the sidecar lands.
    // Re-read the marker after the lock-free sidecar read so a concurrent generation cannot return
    // rows captured before its source rewrite.
    if (generationBefore.status === "committed" && typeof generationBefore.generation === "string"
      && generationBefore.generation.length > 0 && sidecar.mtimeMs >= store.mtimeMs) {
      const promoted = await this.readMemories(this.promotedPath, "memories.promoted.jsonl");
      const generationAfter = JSON.parse(await readFile(this.promotedGenerationPath, "utf8")) as Record<string, unknown>;
      if (generationAfter.status === "committed" && generationAfter.generation === generationBefore.generation) {
        return promoted;
      }
    }
  } catch {
    // sidecar or store missing/unstattable → rebuild from the source of truth below.
  }
  return (await this.list()).filter((memory) => memory.state === "promoted");
}
