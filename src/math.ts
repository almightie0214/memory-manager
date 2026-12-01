export function cosineSimilarity(a: number[], b: number[]): number {
  // A7-T08: mismatched dimensions are not comparable — score 0 rather than silently truncating to
  // the shorter vector (which would compare across incompatible embedding spaces).
  if (a.length !== b.length) return 0;
  const length = a.length;
  if (length === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let index = 0; index < length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
