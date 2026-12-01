import { cosineSimilarity } from "./math.js";

export type RetrievalMetrics = {
  recall: number;
  mrr: number;
  ndcg: number;
  /** Fraction of Top-K occupied by distinct, manually labelled duplicate clusters. */
  diversity: number;
  /** Mean nonnegative pairwise cosine in Top-K (lower is better). */
  redundancy: number;
};

export type EvalHit = { id: string; embedding: number[]; cluster: string };

export function retrievalMetrics(ranking: EvalHit[], relevance: Record<string, number>, k: number): RetrievalMetrics {
  if (!Number.isSafeInteger(k) || k < 1) throw new Error("k must be a positive integer");
  // Repeated ids consume slots but never earn relevance twice.
  const top = ranking.slice(0, k);
  const seen = new Set<string>();
  const grades = top.map(hit => {
    if (seen.has(hit.id)) return 0;
    seen.add(hit.id);
    return relevance[hit.id] ?? 0;
  });
  const ideal = Object.values(relevance).filter(grade => grade > 0).sort((a, b) => b - a);
  const dcg = (values: number[]) => values.reduce((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0);
  const first = grades.findIndex(grade => grade > 0);
  let similarity = 0;
  let pairs = 0;
  for (let i = 0; i < top.length; i++) {
    for (let j = i + 1; j < top.length; j++) {
      similarity += Math.max(0, cosineSimilarity(top[i]!.embedding, top[j]!.embedding));
      pairs++;
    }
  }
  return {
    recall: ideal.length ? grades.filter(grade => grade > 0).length / ideal.length : 0,
    mrr: first < 0 ? 0 : 1 / (first + 1),
    ndcg: ideal.length ? dcg(grades) / dcg(ideal.slice(0, k)) : 0,
    // Use K, not returned length: an empty/short result cannot game the diversity gate.
    diversity: new Set(top.map(hit => hit.cluster)).size / k,
    redundancy: pairs ? similarity / pairs : 0,
  };
}

/** Minimum quality/diversity, maximum redundancy. Nonfinite/missing metrics fail closed. */
export function assertRetrievalThresholds(actual: RetrievalMetrics, thresholds: RetrievalMetrics, label = "retrieval"): void {
  for (const key of ["recall", "mrr", "ndcg", "diversity", "redundancy"] as const) {
    const value = actual[key];
    const threshold = thresholds[key];
    if (!Number.isFinite(value) || !Number.isFinite(threshold) || threshold < 0 || threshold > 1
      || (key === "redundancy" ? value > threshold + 1e-12 : value + 1e-12 < threshold)) {
      throw new Error(`${label}: ${key}=${value} violates ${key === "redundancy" ? "maximum" : "minimum"} ${threshold}`);
    }
  }
}
