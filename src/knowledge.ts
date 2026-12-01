import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { cosineSimilarity } from "./math.js";
import { embedText } from "./ollama.js";

// R11-K1: per-project repo-knowledge index. The repo stays the source of truth — this is only an
// embedding cache over docs/knowledge/*.md summaries, keyed by the main checkout root. The
// useCount/missCount fields are K3's evidence counters: they never regenerate, which is why every
// index mutation is a lock-guarded read-modify-write (store.updateKnowledgeIndex) instead of a
// blind rewrite that could clobber the other writer (hook embed persist vs drain counter increment).
export type KnowledgeDoc = {
  path: string; // repo-relative, forward slashes: docs/knowledge/<file>.md
  hash: string; // sha256 of the doc content — the change detector
  summary: string;
  embedding: number[];
  embedModel: string;
  embedDim: number;
  useCount: number;
  missCount: number;
  // K1 stat short-circuit: an unchanged (mtimeMs, size) skips the full read+sha256. Optional so a
  // legacy index (written before this field existed) migrates lazily — a missing value never matches
  // a real stat, so the doc is read once, then its metadata is banked on the next persist.
  mtimeMs?: number;
  size?: number;
};

export type KnowledgeIndex = { root: string; docs: KnowledgeDoc[] };

// R11 project identity: the main checkout's repo root, derived from `.git` without a subprocess.
// A `.git` directory ⇒ cwd IS a main checkout root. A `.git` file whose pointer names
// <main>/.git/worktrees/<x> ⇒ converge on the main root, so every worktree of one repo writes the
// ONE real index. Anything else (no .git, submodule gitdir, unreadable) ⇒ undefined: the caller
// skips indexing, fail-open. No parent-directory walk — hooks run at the repo root.
export async function resolveProjectRoot(cwd: string): Promise<string | undefined> {
  const gitPath = join(cwd, ".git");
  try {
    const info = await stat(gitPath);
    if (info.isDirectory()) return resolve(cwd);
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(gitPath, "utf8"))?.[1];
    if (!pointer) return undefined;
    const gitdir = isAbsolute(pointer) ? pointer : resolve(cwd, pointer);
    const worktree = /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(gitdir);
    return worktree ? resolve(worktree[1]!) : undefined;
  } catch {
    return undefined;
  }
}

// Separator/case-normalized index key: worktree vs main, \ vs /, and case variants (win32) of one
// root must map to one index file. Only ever hashed into the file name — never used as an fs path.
export function projectKey(root: string): string {
  const normalized = resolve(root).replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function knowledgeIndexPath(dataDir: string, key: string): string {
  return join(dataDir, "knowledge", `${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`);
}

// M9 summary extraction: `summary:` frontmatter line first, first `# ` heading as the fallback.
// Neither ⇒ undefined — the doc is skipped, not an error.
export function extractSummary(content: string): string | undefined {
  const text = content.replace(/^﻿/, ""); // a UTF-8 BOM would defeat both `^`-anchored matches
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const summary = frontmatter && /^summary:\s*(.+)$/m.exec(frontmatter[1]!)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (summary) return summary;
  return /^#\s+(.+)$/m.exec(text)?.[1]?.trim() || undefined;
}

// Plain lock-free read; missing/corrupt ⇒ undefined (the index is a cache and rebuilds).
export async function readKnowledgeIndex(indexPath: string): Promise<KnowledgeIndex | undefined> {
  try {
    const parsed = JSON.parse(await readFile(indexPath, "utf8"));
    return parsed && Array.isArray(parsed.docs) ? (parsed as KnowledgeIndex) : undefined;
  } catch {
    return undefined;
  }
}

// R11-K3: normalize an echoed `kn:` path (prefix already stripped) to the repo-relative form the index
// is keyed by, BEFORE hit/miss classification. Windows workers echo `\`-separated paths and a worktree
// worker may echo an ABSOLUTE path (.../worktrees/<task>/docs/knowledge/x.md); without this both would
// silently miss the index — starving the miss metric M100 declares its only demotion evidence. Rules:
// backslashes → `/`, leading `./` stripped, and any path containing a `docs/knowledge/` segment
// collapses to that suffix (absorbs absolute/worktree prefixes). No index lookup here — a normalized
// path that resolves to no indexed doc is ignored fail-open by the caller.
export function normalizeKnPath(
  path: string,
  caseInsensitive = process.platform === "win32"
): string {
  const slashed = path.replace(/\\/g, "/").replace(/^\.\//, "");
  // win32 project keys are case-folded (projectKey lowercases), so a worker echoing a case-variant
  // `Docs/Knowledge/` segment must still collapse — locate case-insensitively, slice the original.
  const haystack = caseInsensitive ? slashed.toLowerCase() : slashed;
  const idx = haystack.indexOf("docs/knowledge/");
  return idx >= 0 ? slashed.slice(idx) : slashed;
}

export type KnowledgeHit = { path: string; summary: string; score: number };

const KNOWLEDGE_CONFIDENCE_GAP = 0.03;

function explicitKnowledgePaths(text: string | undefined): string[] {
  if (!text) return [];
  const paths: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const token = raw.trim().replace(/^kn:/, "")
      .replace(/^[^\p{L}\p{N}/._-]+|[^\p{L}\p{N}/._-]+$/gu, "");
    if (token.startsWith("docs/knowledge/")
        && token.endsWith(".md")
        && !paths.includes(token)) {
      paths.push(token);
    }
  }
  return paths;
}

// R11-K2: rank banked summaries against the query embedding memory recall already produced.
// Dim-mismatched entries are unservable until K1 re-embeds them (same rule as memory search).
export function rankKnowledge(
  docs: KnowledgeDoc[],
  queryEmbedding: number[],
  options: { minScore: number; limit?: number; queryText?: string; focusTail?: boolean }
): KnowledgeHit[] {
  const explicitRanks = new Map(explicitKnowledgePaths(options.queryText).map((path, index) => [path, index]));
  const ranked = docs
    .filter((doc) => doc.embedDim === queryEmbedding.length)
    .map((doc) => ({ path: doc.path, summary: doc.summary, score: cosineSimilarity(queryEmbedding, doc.embedding) }))
    .filter((hit) => hit.score >= options.minScore)
    .sort((a, b) => {
      const aRank = explicitRanks.get(a.path);
      const bRank = explicitRanks.get(b.path);
      if (aRank !== undefined || bRank !== undefined) {
        if (aRank === undefined) return 1;
        if (bRank === undefined) return -1;
        return aRank - bRank;
      }
      return b.score - a.score;
    })
    .slice(0, options.limit ?? 5);
  if (!options.focusTail) return ranked;

  // Query-authored paths stay pinned in authored order, so their score order is intentionally
  // unstable. Compare the strongest explicit hit to the semantic head once, then look for cliffs
  // only inside the score-sorted semantic tail; reordering explicit paths cannot change the cut.
  const explicitHits = ranked.filter((hit) => explicitRanks.has(hit.path));
  const semanticStart = explicitHits.length;
  if (semanticStart >= ranked.length) return ranked;
  if (explicitHits.length > 0
      && Math.max(...explicitHits.map((hit) => hit.score)) - ranked[semanticStart]!.score >= KNOWLEDGE_CONFIDENCE_GAP) {
    return ranked.slice(0, semanticStart);
  }
  for (let index = semanticStart; index < ranked.length - 1; index++) {
    if (ranked[index]!.score - ranked[index + 1]!.score >= KNOWLEDGE_CONFIDENCE_GAP) {
      return ranked.slice(0, index + 1);
    }
  }
  return ranked;
}

// K2 serve-side load: the project's already-banked index docs; [] on any failure, fail-open.
async function loadKnowledgeDocs(cwd: string, dataDir: string): Promise<KnowledgeDoc[]> {
  const root = await resolveProjectRoot(cwd);
  if (!root) return [];
  return (await readKnowledgeIndex(knowledgeIndexPath(dataDir, projectKey(root))))?.docs ?? [];
}

export type ServeRecallOptions<M> = {
  text: string;
  cwd: string;
  dataDir: string;
  embedModel: string;
  // A4-T08: threshold for the knowledge corpus only (config.knowledgeMinScore); memory search keeps its
  // own config.minScore inside searchMemories. Two differently-shaped corpora need two thresholds.
  knowledgeMinScore: number;
  // Seams so verify:offline can drive the union trigger without Ollama or importing hook.ts.
  embedQuery: (text: string) => Promise<number[]>;
  searchMemories: (text: string, queryEmbedding: number[] | undefined) => Promise<M[]>;
};

// K2: serve both corpora off ONE query embedding, strictly from the already-banked index — serving
// never waits on new embeds; this call's indexing (after serving) feeds the NEXT call. The hook
// owns the query embed only when a warmed same-model doc exists to rank; otherwise memory search
// keeps owning it (and skips it entirely on an empty store), so a repo without a usable index stays
// byte- and wall-time-identical to the pre-R11 memory-only path. Returns undefined only when BOTH
// corpora miss — the (memory ∪ knowledge) union is the injection trigger: memory 0 + knowledge N is
// a relay-only machine's PRIMARY serving mode, never an early return.
export async function serveRecall<M>(options: ServeRecallOptions<M>): Promise<{ memories: M[]; knowledge: KnowledgeHit[]; knowledgeAvailable: boolean } | undefined> {
  const docs = (await loadKnowledgeDocs(options.cwd, options.dataDir)).filter((doc) => doc.embedModel === options.embedModel);
  // K3: a warmed corpus (≥1 usable indexed doc) means the worker COULD have consulted docs/knowledge even
  // if ranking served none — the signal that opens the miss channel in the Usage Echo instruction.
  const knowledgeAvailable = docs.length > 0;
  const queryEmbedding = docs.length > 0 ? await options.embedQuery(options.text) : undefined;
  const memories = await options.searchMemories(options.text, queryEmbedding);
  const knowledge = queryEmbedding
    ? rankKnowledge(docs, queryEmbedding, {
        minScore: options.knowledgeMinScore,
        queryText: options.text,
        focusTail: true
      })
    : [];
  return memories.length > 0 || knowledge.length > 0 ? { memories, knowledge, knowledgeAvailable } : undefined;
}

export type KnowledgeIndexOptions = {
  cwd: string;
  dataDir: string;
  ollamaHost: string;
  embedModel: string;
  // The shared wall-clock deadline measured from HOOK START (epoch ms) — never a fresh clock
  // started at indexing: a slow serve phase shrinks the embed window.
  deadlineAt: number;
  // Per-call embed-window cap (SELF_IMPROVE_KNOWLEDGE_EMBED_MS); 0 disables indexing.
  embedBudgetMs: number;
  // Lock-guarded atomic RMW (store.updateKnowledgeIndex) — called once per completed embed, so a
  // caller killing the process (hook's process.exit(0), relay's 8s exit-kill) loses at most the
  // one in-flight embed and warm-up converges across calls.
  persist: (indexPath: string, mutate: (index: KnowledgeIndex | undefined) => KnowledgeIndex) => Promise<void>;
  // Test seam; defaults to the real Ollama embed, abort-bounded at the given remainder.
  embed?: (text: string, timeoutMs: number) => Promise<number[]>;
};

// K1: maintain the per-project knowledge index. Scan is stat/hash only; new/changed/model-mismatched
// summaries are embedded under the shared deadline, each embed persisted immediately. Every failure
// path fails open (skip); an embed error propagates so the hook logs it — banked entries survive.
export async function indexRepoKnowledge(options: KnowledgeIndexOptions): Promise<void> {
  const remaining = () => Math.min(options.embedBudgetMs, options.deadlineAt - Date.now());
  if (remaining() <= 0) return; // serving already spent the shared deadline

  const root = await resolveProjectRoot(options.cwd);
  if (!root) return; // unresolvable project identity → skip, fail-open

  const docsDir = join(root, "docs", "knowledge");
  let names: string[];
  try {
    names = await readdir(docsDir);
  } catch (error) {
    // Dir truly gone ⇒ every banked doc must fall out below (a never-indexed repo just no-ops).
    // Any other fs error stays fail-open — never evict the index on a transient failure.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return;
    names = [];
  }

  // Read the banked index BEFORE scanning so the stat short-circuit can reuse unchanged hashes.
  const key = projectKey(root);
  const indexPath = knowledgeIndexPath(options.dataDir, key);
  const current = (await readKnowledgeIndex(indexPath))?.docs ?? [];
  const currentByPath = new Map(current.map((doc) => [doc.path, doc]));

  const scanned = new Map<string, { hash: string; summary: string; mtimeMs: number; size: number }>();
  // A doc whose stat/read transiently failed (Windows AV EBUSY, EISDIR, …) is NOT a deletion: keep its
  // banked entry so useCount/missCount (K3's only evidence) survive. Only readdir-absent paths evict.
  const readFailed = new Set<string>();
  for (const name of names.filter((entry) => entry.endsWith(".md")).sort()) {
    const path = `docs/knowledge/${name}`;
    const filePath = join(docsDir, name);
    let info;
    try {
      info = await stat(filePath);
    } catch {
      readFailed.add(path); // transient stat failure — preserve, do not evict
      continue;
    }
    const existing = currentByPath.get(path);
    // Stat short-circuit: identical (mtimeMs, size) ⇒ content is unchanged, reuse the banked
    // hash/summary and skip the full read+sha256. A legacy entry (no mtimeMs) never matches, so it is
    // read once and its metadata banked below.
    if (existing && existing.mtimeMs === info.mtimeMs && existing.size === info.size) {
      scanned.set(path, { hash: existing.hash, summary: existing.summary, mtimeMs: info.mtimeMs, size: info.size });
      continue;
    }
    try {
      const content = await readFile(filePath, "utf8");
      const summary = extractSummary(content);
      if (!summary) continue; // neither summary nor heading → skipped, not an error
      scanned.set(path, { hash: createHash("sha256").update(content).digest("hex"), summary, mtimeMs: info.mtimeMs, size: info.size });
    } catch {
      readFailed.add(path); // transient read failure — preserve the banked entry, next call retries
    }
  }

  // Deleted docs fall out of the index — but a read/stat-failed path is preserved (symmetric with the
  // readdir ENOENT rule). The mutate re-filters the LOCKED snapshot, so a concurrent writer's entries
  // for still-present paths are never clobbered by our pre-lock read.
  if (current.some((doc) => !scanned.has(doc.path) && !readFailed.has(doc.path))) {
    await options.persist(indexPath, (index) => ({
      root: key,
      docs: (index?.docs ?? []).filter((doc) => scanned.has(doc.path) || readFailed.has(doc.path))
    }));
  }

  const pending = [...scanned].filter(([path, entry]) => {
    const existing = currentByPath.get(path);
    return !existing || existing.hash !== entry.hash || existing.embedModel !== options.embedModel;
  });

  // Bank fresh (mtimeMs, size) for unchanged, non-pending docs whose stored metadata drifted (or is
  // absent — legacy migration, or a git op that touched mtime without changing content). One batched
  // write, only on drift; without it the stat short-circuit could never engage for these docs.
  const pendingPaths = new Set(pending.map(([path]) => path));
  const metaDrift = [...scanned].filter(([path, entry]) => {
    if (pendingPaths.has(path)) return false; // pending docs get fresh metadata from the embed persist
    const existing = currentByPath.get(path);
    return !!existing && (existing.mtimeMs !== entry.mtimeMs || existing.size !== entry.size);
  });
  if (metaDrift.length > 0) {
    const drifted = new Map(metaDrift.map(([path, entry]) => [path, entry]));
    await options.persist(indexPath, (index) => ({
      root: key,
      docs: (index?.docs ?? []).map((doc) => {
        const sync = drifted.get(doc.path);
        // Only stamp when the LOCKED doc still carries the hash we scanned: a concurrent writer that
        // re-embedded newer content already banked its own (mtimeMs, size), and our pre-lock stat is
        // stale for it — stamping would defeat that entry's short-circuit for one extra scan.
        return sync && doc.hash === sync.hash ? { ...doc, mtimeMs: sync.mtimeMs, size: sync.size } : doc;
      })
    }));
  }

  if (pending.length === 0) return;

  const embed = options.embed ?? ((text: string, timeoutMs: number) => embedText(options.ollamaHost, options.embedModel, text, timeoutMs));
  for (const [path, entry] of pending) {
    // Shared-deadline check BEFORE each embed, and the in-flight embed is bounded by the remainder
    // twice over: the real embed ABORTS its fetch at the budget (no socket outlives the window, so
    // the hook's exit never reaps a live request), and the race timer backstops an embed impl that
    // ignores its timeout. An unbounded embed (cold model load; embedText's default is 15s) would
    // block the turn (P3). Abandoning is safe: every completed embed persisted immediately below.
    const budget = remaining();
    if (budget <= 0) return;
    let embedding: number[] | undefined;
    try {
      embedding = await raceEmbed(embed(entry.summary, budget), budget);
    } catch (error) {
      if (isTimeout(error)) return; // the aborted in-flight embed = abandoned on overrun
      throw error;
    }
    if (!embedding) return; // over budget mid-embed → abandon; the remainder waits for the next call
    await options.persist(indexPath, (index) => {
      const others = (index?.docs ?? []).filter((doc) => doc.path !== path);
      const previous = (index?.docs ?? []).find((doc) => doc.path === path);
      return {
        root: key,
        docs: [...others, {
          path,
          hash: entry.hash,
          summary: entry.summary,
          embedding,
          embedModel: options.embedModel,
          embedDim: embedding.length,
          mtimeMs: entry.mtimeMs,
          size: entry.size,
          // K3 counters survive re-embeds — they are evidence, not cache.
          useCount: previous?.useCount ?? 0,
          missCount: previous?.missCount ?? 0
        }]
      };
    });
  }
}

// An over-budget embed surfaces as an abort: embedText's AbortSignal.timeout rejection arrives
// wrapped in OllamaError (cause), a raw TimeoutError from a custom embed counts too.
function isTimeout(error: unknown): boolean {
  return (error as any)?.name === "TimeoutError" || (error as any)?.cause?.name === "TimeoutError";
}

// Race one embed against the shared remainder. Timeout ⇒ undefined (abandon; the hook's
// process.exit(0) reaps the in-flight fetch). The embed promise is wrapped BEFORE racing so a
// rejection after a lost race never surfaces as an unhandled rejection; a rejection that wins the
// race rethrows to the caller (fail-open logging there).
async function raceEmbed(embedding: Promise<number[]>, budgetMs: number): Promise<number[] | undefined> {
  const settled = embedding.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error })
  );
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    settled,
    new Promise<undefined>((resolveTimeout) => { timer = setTimeout(() => resolveTimeout(undefined), budgetMs); })
  ]).finally(() => clearTimeout(timer));
  if (!outcome) return undefined;
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
