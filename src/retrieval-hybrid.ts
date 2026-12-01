import { cosineSimilarity } from "./math.js";
import { memorySearchText } from "./text.js";
import type { RetrievalOptions, SearchResult } from "./types.js";

/** Preserve exact code tokens alongside components. Fixed Unicode rules avoid ICU segmentation drift. */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const raw of text.normalize("NFKC").match(/[\p{L}\p{N}]+(?:[_.:/\\-][\p{L}\p{N}]+)*/gu) ?? []) {
    const parts = raw.replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
      .toLowerCase().split(/[^\p{L}\p{N}]+/u);
    const variants = new Set([raw.toLowerCase().replace(/\\/g, "/"), ...parts]);
    for (const part of parts) {
      // Bigrams match CJK compounds and Korean stems with attached particles, without a dictionary.
      for (const run of part.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []) {
        const chars = Array.from(run);
        for (let i = 0; i < chars.length - 1; i++) variants.add(chars[i]! + chars[i + 1]!);
      }
    }
    tokens.push(...variants);
  }
  return tokens;
}

/** Okapi BM25, k1=1.2, b=0.75, positive Robertson IDF. Query term frequency is ignored. */
export function bm25Scores(query: string, documents: string[]): number[] {
  const terms = new Set(tokenize(query));
  const counts = documents.map(text => {
    const tokens = tokenize(text);
    const frequencies = new Map<string, number>();
    for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    return { length: tokens.length, frequencies };
  });
  const averageLength = counts.reduce((sum, doc) => sum + doc.length, 0) / (counts.length || 1) || 1;
  const idf = new Map<string, number>();
  for (const term of terms) {
    const df = counts.reduce((sum, doc) => sum + Number(doc.frequencies.has(term)), 0);
    idf.set(term, Math.log(1 + (documents.length - df + 0.5) / (df + 0.5)));
  }
  return counts.map(doc => {
    let score = 0;
    for (const term of terms) {
      const tf = doc.frequencies.get(term) ?? 0;
      if (tf) score += idf.get(term)! * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * doc.length / averageLength));
    }
    return score;
  });
}

const byId = (a: SearchResult, b: SearchResult): number => a.memory.id < b.memory.id ? -1 : a.memory.id > b.memory.id ? 1 : 0;

/** Candidates have already passed trust, identity, scope and raw-cosine relevance gates. */
export function rankHybrid(query: string, candidates: SearchResult[], options: RetrievalOptions & { limit?: number } = {}): SearchResult[] {
  const mode = options.retrievalMode ?? "dense";
  if (mode === "dense") return [...candidates].sort((a, b) => b.rankScore - a.rankScore).slice(0, options.limit ?? 5);
  if (mode !== "hybrid-rrf" && mode !== "hybrid-rrf-mmr") throw new Error("Invalid retrievalMode");
  const rrfK = options.rrfK ?? 60;
  const lambda = options.mmrLambda ?? 0.7;
  const limit = options.limit ?? 5;
  const poolSize = options.mmrCandidates ?? Math.max(50, limit);
  if (!Number.isFinite(rrfK) || rrfK <= 0) throw new Error("rrfK must be finite and positive");
  if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) throw new Error("mmrLambda must be in [0, 1]");
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("limit must be a nonnegative integer");
  if (!Number.isSafeInteger(poolSize) || poolSize < 1) throw new Error("mmrCandidates must be a positive integer");
  if (!limit || !candidates.length) return [];

  const lexical = bm25Scores(query, candidates.map(({ memory }) => memorySearchText(memory)));
  const hits = candidates.map((hit, i) => ({ ...hit, lexicalScore: lexical[i]!, fusedScore: 0, retrievalMode: mode }));
  // Dense rank retains evidence-based boosts; RRF makes dense and lexical scales comparable.
  [...hits].sort((a, b) => b.rankScore - a.rankScore || byId(a, b))
    .forEach((hit, i) => { hit.fusedScore += 1 / (rrfK + i + 1); });
  [...hits].filter(hit => hit.lexicalScore > 0).sort((a, b) => b.lexicalScore - a.lexicalScore || byId(a, b))
    .forEach((hit, i) => { hit.fusedScore += 1 / (rrfK + i + 1); });
  hits.sort((a, b) => b.fusedScore - a.fusedScore || byId(a, b));
  if (mode === "hybrid-rrf") return hits.slice(0, limit);

  // Bound pairwise work to O(pool * K * dimension), caching each candidate's maximum redundancy.
  const pool = hits.slice(0, Math.max(limit, poolSize));
  const selected: SearchResult[] = [];
  const redundancy = new Map<SearchResult, number>();
  const maxScore = pool[0]!.fusedScore;
  while (pool.length && selected.length < limit) {
    let best = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const hit = pool[i]!;
      const last = selected.at(-1);
      const similarity = last ? cosineSimilarity(hit.memory.embedding, last.memory.embedding) : 0;
      // Legacy vectors can overflow cosine arithmetic. Unknown similarity must not win diversity.
      const boundedSimilarity = Number.isFinite(similarity) ? Math.min(1, Math.max(0, similarity)) : 1;
      const penalty = Math.max(redundancy.get(hit) ?? 0, boundedSimilarity);
      redundancy.set(hit, penalty);
      const score = lambda * (hit.fusedScore / maxScore) - (1 - lambda) * penalty;
      // Stable fused order breaks ties, including lambda=0's first pick.
      if (score > bestScore) { best = i; bestScore = score; }
    }
    selected.push({ ...pool.splice(best, 1)[0]!, mmrScore: bestScore });
  }
  return selected;
}
