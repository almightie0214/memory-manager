import type { AgentMemory, MemoryCandidate, MemoryInput } from "./types.js";

export function slugify(input: string): string {
  // A4-T09: keep any Unicode letter/number (\p{L}\p{N}) so Korean (and other non-ASCII) titles
  // survive instead of collapsing to the "memory" fallback. NFKC composes Hangul rather than
  // decomposing it to jamo. Keep "_" so it stays a word separator (the collapse step below turns it
  // into "-") rather than being deleted and gluing words together. Slice BEFORE the edge-hyphen
  // strip so an 80-char cut landing on a separator doesn't leave a trailing "-".
  return input
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/[-\s_]+/g, "-")
    .toLowerCase()
    .slice(0, 80)
    .replace(/^-+|-+$/g, "") || "memory";
}

export function normalizeTags(tags: string[] | undefined): string[] {
  return Array.from(
    new Set(
      (tags ?? [])
        .map((tag) => tag.trim().replace(/^#/, "").toLowerCase())
        .filter(Boolean)
    )
  ).sort();
}

// A4-T08: embed only the semantic fields, and emit a labelled line ONLY when its value is non-empty.
// The old fixed scaffold (a line per field even when blank, plus Kind/Project/Harness/Evidence and a
// second Importance signal boostFactor already applies) rendered near-identical structure across every
// memory, lifting the cosine floor — inflating the 0.85 conflict gate's false positives and depressing
// query-vs-memory scores until minScore had to sag to 0.25. Dropping it de-correlates unrelated memories.
// Both sides of every cosine comparison go through this one function, so candidate and stored text stay
// shape-matched ([[embedding-comparison-needs-matching-builder-text]]); the scaffold change is why
// A4-T08 bumps embeddingVersion so old-shape vectors fall out of ranking rather than skewing it.
export function memorySearchText(input: MemoryInput | AgentMemory): string {
  const tags = (input.tags ?? []).join(", ");
  return [
    `Title: ${input.title}`,
    input.summary ? `Summary: ${input.summary}` : "",
    input.content ? `Content: ${input.content}` : "",
    input.context ? `Context: ${input.context}` : "",
    input.lesson ? `Lesson: ${input.lesson}` : "",
    input.action ? `Action: ${input.action}` : "",
    tags ? `Tags: ${tags}` : ""
  ].filter(Boolean).join("\n");
}

// R18-T09 (P10): the ONE quoting helper every derived-note frontmatter scalar goes through.
// Plain-safe values (ids, states, numbers, booleans) stay bare so normal mirrors don't churn;
// anything else — newline, colon, quote, leading punctuation, Unicode — becomes a JSON string,
// which is a valid YAML double-quoted flow scalar. The value round-trips as one scalar and can
// never forge extra frontmatter lines (e.g. an injected "state:").
const YAML_PLAIN_SAFE = /^\w[\w./-]*$/;
export function yamlScalar(value: string | number | boolean): string {
  const text = String(value);
  return YAML_PLAIN_SAFE.test(text) ? text : JSON.stringify(text);
}

export function compactLine(input: unknown, max = 240): string {
  const line = String(input ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

export function formatMemory(memory: AgentMemory, score?: number): string {
  const scoreLine = typeof score === "number" ? `score: ${score.toFixed(3)}\n` : "";
  const tagLine = memory.tags.length ? `tags: ${memory.tags.map((tag) => `#${tag}`).join(" ")}\n` : "";

  return [
    `### ${memory.title}`,
    scoreLine + tagLine + `id: ${memory.id}\nkind: ${memory.kind}\nstate: ${memory.state}\nimportance: ${memory.importance}\nusefulness: ${memory.usefulness}`,
    `summary: ${memory.summary}`,
    memory.content ? `content: ${memory.content}` : "",
    memory.lesson ? `lesson: ${memory.lesson}` : "",
    memory.action ? `action: ${memory.action}` : "",
    // A3-T08: a correction is the only visible effect of a non-downward correction — surface it at
    // recall time. compactLine one-lines it (A1-T04 injection rule; the note may hold \n-joined history).
    memory.correctionNote ? `correction: ${compactLine(memory.correctionNote)}` : "",
    `context: ${memory.context}`
  ].filter(Boolean).join("\n");
}

// C3: render a candidate as an actionable review entry — always show its memoryId, and give the exact
// next MCP call: promote_memory for a validated (memory-backed) candidate, accept_candidate for a
// gate-failed one. The list is a to-do list, not a snapshot.
export function formatCandidateReview(candidate: MemoryCandidate): string {
  const next = candidate.memoryId
    ? candidate.state === "validated"
      ? `next: promote_memory { "id": "${candidate.memoryId}", "reason": "<why this should affect future behavior>" }`
      : `next: memory ${candidate.memoryId} is ${candidate.state}`
    : `next: accept_candidate { "candidateId": "${candidate.id}", "reason": "<why this is durable>" }`;

  return [
    `### ${candidate.title}`,
    `id: ${candidate.id}\nstate: ${candidate.state}\nkind: ${candidate.kind}\nmemoryId: ${candidate.memoryId ?? "(none — gate-failed)"}`,
    `project: ${candidate.project} · harness: ${candidate.harness}`,
    `summary: ${candidate.summary}`,
    candidate.futureUse ? `futureUse: ${candidate.futureUse}` : "",
    next
  ].filter(Boolean).join("\n");
}
