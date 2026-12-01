import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildRecallLog, emitRecallInjection } from "../dist/checkpoints.js";
import { knowledgeIndexPath, projectKey, serveRecall } from "../dist/knowledge.js";
import { cosineSimilarity } from "../dist/math.js";
import { embeddingVersionFor, MemoryStore } from "../dist/store.js";

const round = (value) => Number(value.toFixed(6));
const ratio = (numerator, denominator) => denominator === 0 ? 0 : round(numerator / denominator);
const AR_MAX_KNOWLEDGE_POINTERS = 16;

function percentile95(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

function requireFixture(fixture) {
  if (fixture?.schemaVersion !== 1) throw new Error("fixture.schemaVersion must be 1");
  if (!fixture.config || !Array.isArray(fixture.corpus?.personal) || !Array.isArray(fixture.corpus?.knowledge)) {
    throw new Error("fixture must include config and personal/knowledge corpora");
  }
  if (!Array.isArray(fixture.queries) || fixture.queries.length === 0) {
    throw new Error("fixture.queries must be a non-empty array");
  }

  const { config } = fixture;
  for (const key of ["embedModel", "embeddingVersion", "embeddingDim", "personalMinScore", "knowledgeMinScore", "personalLimit", "knowledgeLimit", "project"]) {
    if (config[key] === undefined) throw new Error(`fixture.config.${key} is required`);
  }
  if (config.embeddingVersion !== embeddingVersionFor(config.embedModel)) {
    throw new Error("fixture.config.embeddingVersion does not match the production embedding version");
  }
  if (!fixture.corpus.knowledge.some((doc) => doc.embedModel === config.embedModel && doc.embedDim === config.embeddingDim)) {
    throw new Error("fixture must include at least one warmed, compatible knowledge document");
  }
}

function evaluationConfig(fixtureConfig, dataDir) {
  return {
    dataDir,
    ollamaHost: "http://127.0.0.1:11434",
    embedModel: fixtureConfig.embedModel,
    extractModel: "unused-by-recall-evaluator",
    obsidianFolder: "unused",
    repoMemoryFolder: "unused",
    graphifyDir: join(dataDir, "graphify"),
    hookMode: "off",
    minScore: fixtureConfig.personalMinScore,
    knowledgeMinScore: fixtureConfig.knowledgeMinScore,
    eventLogCap: 1,
    echoTtlMs: 0,
    extractCtx: 2048,
    drainBudget: 1,
    knowledgeEmbedMs: 0,
    hookBudgetMs: 1,
    drainDeadlineMs: 1,
    eventBacklogWarn: 1,
    allowRemoteOllama: false
  };
}

function embeddingCoverage(fixture) {
  const { embedModel, embeddingVersion, embeddingDim } = fixture.config;
  const queryCompatible = fixture.queries.map((query) =>
    Array.isArray(query.embedding) && query.embedding.length === embeddingDim
  );
  const personalCompatible = fixture.corpus.personal.map((memory) =>
    memory.state === "promoted"
    && memory.embeddingModel === embedModel
    && memory.embeddingVersion === embeddingVersion
    && memory.embeddingDim === embeddingDim
    && Array.isArray(memory.embedding)
    && memory.embedding.length === embeddingDim
  );
  const knowledgeCompatible = fixture.corpus.knowledge.map((doc) =>
    doc.embedModel === embedModel
    && doc.embedDim === embeddingDim
    && Array.isArray(doc.embedding)
    && doc.embedding.length === embeddingDim
  );
  const checks = [...queryCompatible, ...personalCompatible, ...knowledgeCompatible];
  return ratio(checks.filter(Boolean).length, checks.length);
}

function judgeMemory(result) {
  return {
    id: result.memory.id,
    title: result.memory.title,
    summary: result.memory.summary,
    project: result.memory.project,
    harness: result.memory.harness,
    importance: result.memory.importance,
    usefulness: result.memory.usefulness,
    archiveCandidate: result.memory.archiveCandidate,
    score: round(result.score),
    rankScore: round(result.rankScore)
  };
}

function judgeKnowledge(hit) {
  return {
    path: hit.path,
    summary: hit.summary,
    score: round(hit.score)
  };
}

export function relayKnowledgePointers(block) {
  const withoutServedMarker = block
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("mm-knowledge-served:"))
    .join("\n");
  const paths = [];
  for (const raw of withoutServedMarker.split(/[\s,]+/)) {
    const token = raw.trim().replace(/^kn:/, "")
      .replace(/^[^\p{L}\p{N}/._-]+|[^\p{L}\p{N}/._-]+$/gu, "");
    if (token.startsWith("docs/knowledge/")
        && token.endsWith(".md")
        && !paths.includes(token)) {
      paths.push(token);
      if (paths.length >= AR_MAX_KNOWLEDGE_POINTERS) break;
    }
  }
  return paths;
}

async function emittedKnowledge(served, knowledge, corpus, query, tempDataDir, tempRepoDir, emitInjection) {
  if (!served) return [];
  const printed = [];
  await emitInjection(
    served.memories.map(({ memory }) => memory),
    {
      harness: "relay",
      cwd: tempRepoDir,
      receivedAt: query.source?.receivedAt ?? "2026-07-01T00:00:00.000Z",
      dataDir: tempDataDir,
      nonce: query.id
    },
    {
      writeContext: async () => {},
      print: (line) => printed.push(line),
      appendEvidence: async () => {},
      onError: async (error) => { throw error; }
    },
    knowledge,
    served.knowledgeAvailable
  );
  const byPath = new Map(corpus.map((doc) => [
    doc.path,
    {
      path: doc.path,
      summary: doc.summary,
      score: doc.embedding.length === query.embedding.length
        ? cosineSimilarity(query.embedding, doc.embedding)
        : 0
    }
  ]));
  for (const hit of knowledge) byPath.set(hit.path, hit);
  return relayKnowledgePointers(printed.join("\n")).map((path) =>
    byPath.get(path) ?? { path, summary: "", score: 0 }
  );
}

export async function evaluateFixture(fixture, dependencies = {}) {
  requireFixture(fixture);
  const startedAt = performance.now();
  const tempDataDir = await mkdtemp(join(tmpdir(), "mm-recall-eval-"));
  const tempRepoDir = join(tempDataDir, "repo");
  const emitInjection = dependencies.emitRecallInjection ?? emitRecallInjection;

  try {
    const memoryRows = fixture.corpus.personal.map((memory) => JSON.stringify(memory)).join("\n");
    await mkdir(join(tempRepoDir, ".git"), { recursive: true });
    await writeFile(join(tempDataDir, "memories.jsonl"), memoryRows ? `${memoryRows}\n` : "", "utf8");
    await writeFile(join(tempDataDir, "memories.promoted.jsonl"), memoryRows ? `${memoryRows}\n` : "", "utf8");
    const indexPath = knowledgeIndexPath(tempDataDir, projectKey(tempRepoDir));
    await mkdir(dirname(indexPath), { recursive: true });
    await writeFile(indexPath, JSON.stringify({ root: tempRepoDir, docs: fixture.corpus.knowledge }), "utf8");

    const store = new MemoryStore(evaluationConfig(fixture.config, tempDataDir));
    const knownIrrelevant = new Set(fixture.knownIrrelevantMemoryIds ?? []);
    const samples = [];

    let candidateNonemptyQueries = 0;
    let deliveredNonemptyQueries = 0;
    let expectedPathCount = 0;
    let candidateRecalledExpectedPathCount = 0;
    let candidateExpectedPathReciprocalRank = 0;
    let deliveredRecalledExpectedPathCount = 0;
    let deliveredExpectedPathReciprocalRank = 0;
    let candidatePersonalResultCount = 0;
    let candidateKnowledgeResultCount = 0;
    let deliveredCandidateKnowledgeResultCount = 0;
    let deliveredKnowledgeResultCount = 0;
    let crossProjectPersonalCount = 0;
    let knownIrrelevantQueryCount = 0;
    const candidateResultCounts = [];
    const deliveredResultCounts = [];

    for (const query of fixture.queries) {
      const served = await serveRecall({
        text: query.text,
        cwd: tempRepoDir,
        dataDir: tempDataDir,
        embedModel: fixture.config.embedModel,
        knowledgeMinScore: fixture.config.knowledgeMinScore,
        embedQuery: async () => query.embedding,
        searchMemories: (text, queryEmbedding) => store.search(text, {
          queryEmbedding,
          minScore: fixture.config.personalMinScore,
          limit: fixture.config.personalLimit
        })
      });
      const personal = served?.memories ?? [];
      const knowledge = served?.knowledge ?? [];
      const deliveredKnowledge = await emittedKnowledge(
        served,
        knowledge,
        fixture.corpus.knowledge,
        query,
        tempDataDir,
        tempRepoDir,
        emitInjection
      );
      const candidateTotal = personal.length + knowledge.length;
      if (candidateTotal > 0) candidateNonemptyQueries++;
      if (deliveredKnowledge.length > 0) deliveredNonemptyQueries++;
      candidateResultCounts.push(candidateTotal);
      deliveredResultCounts.push(deliveredKnowledge.length);
      candidatePersonalResultCount += personal.length;
      candidateKnowledgeResultCount += knowledge.length;
      deliveredKnowledgeResultCount += deliveredKnowledge.length;
      const candidateKnowledgePaths = new Set(knowledge.map((hit) => hit.path));
      deliveredCandidateKnowledgeResultCount += deliveredKnowledge.filter((hit) =>
        candidateKnowledgePaths.has(hit.path)
      ).length;

      const queryProject = String(query.project ?? fixture.config.project).toLowerCase();
      crossProjectPersonalCount += personal.filter(({ memory }) =>
        Boolean(memory.project) && memory.project.toLowerCase() !== queryProject
      ).length;
      if (personal.some(({ memory }) => knownIrrelevant.has(memory.id))) knownIrrelevantQueryCount++;

      const expectedPaths = [...new Set(query.expectedKnowledgePaths ?? [])];
      for (const expectedPath of expectedPaths) {
        expectedPathCount++;
        const candidateRank = knowledge.findIndex((hit) => hit.path === expectedPath);
        if (candidateRank >= 0) {
          candidateRecalledExpectedPathCount++;
          candidateExpectedPathReciprocalRank += 1 / (candidateRank + 1);
        }
        const deliveredRank = deliveredKnowledge.findIndex((hit) => hit.path === expectedPath);
        if (deliveredRank >= 0) {
          deliveredRecalledExpectedPathCount++;
          deliveredExpectedPathReciprocalRank += 1 / (deliveredRank + 1);
        }
      }

      const recallLog = buildRecallLog(
        query.text,
        personal.map(({ memory, score }) => ({ id: memory.id, score })),
        knowledge
      );
      samples.push({
        id: query.id,
        bucket: query.bucket,
        query: query.text,
        expectedKnowledgePaths: expectedPaths,
        source: query.source,
        returnedMemoryIds: recallLog.returnedMemoryIds,
        scores: recallLog.scores.map(round),
        results: {
          personal: personal.map(judgeMemory),
          knowledge: knowledge.map(judgeKnowledge)
        },
        delivered: {
          knowledge: deliveredKnowledge.map(judgeKnowledge)
        }
      });
    }

    const personalEchoBase = fixture.queries.filter((query) => query.source?.historicalPersonalServed);
    const knowledgeEchoBase = fixture.queries.filter((query) => query.source?.historicalKnowledgeServed);
    const maxCandidateResultCount = fixture.config.personalLimit + fixture.config.knowledgeLimit;

    return {
      query_count: fixture.queries.length,
      nonempty_result_rate: ratio(deliveredNonemptyQueries, fixture.queries.length),
      explicit_path_recall: ratio(deliveredRecalledExpectedPathCount, expectedPathCount),
      p95_result_count: percentile95(deliveredResultCounts),
      fixture_embedding_coverage: embeddingCoverage(fixture),
      fixture_binding_rate: ratio(fixture.queries.filter((query) => query.source?.bound).length, fixture.queries.length),
      knowledge_pointer_delivery_rate: ratio(deliveredCandidateKnowledgeResultCount, candidateKnowledgeResultCount),
      explicit_path_mrr: ratio(deliveredExpectedPathReciprocalRank, expectedPathCount),
      candidate_nonempty_result_rate: ratio(candidateNonemptyQueries, fixture.queries.length),
      candidate_explicit_path_recall: ratio(candidateRecalledExpectedPathCount, expectedPathCount),
      candidate_explicit_path_mrr: ratio(candidateExpectedPathReciprocalRank, expectedPathCount),
      candidate_cross_project_personal_rate: ratio(crossProjectPersonalCount, candidatePersonalResultCount),
      candidate_known_irrelevant_memory_rate: ratio(knownIrrelevantQueryCount, fixture.queries.length),
      candidate_personal_result_count: candidatePersonalResultCount,
      candidate_knowledge_result_count: candidateKnowledgeResultCount,
      delivered_knowledge_result_count: deliveredKnowledgeResultCount,
      personal_echo_coverage: ratio(personalEchoBase.filter((query) => query.source?.personalEchoObserved).length, personalEchoBase.length),
      knowledge_echo_coverage: ratio(knowledgeEchoBase.filter((query) => query.source?.knowledgeEchoObserved).length, knowledgeEchoBase.length),
      mean_result_count: ratio(deliveredResultCounts.reduce((sum, count) => sum + count, 0), deliveredResultCounts.length),
      full_result_set_rate: ratio(deliveredResultCounts.filter((count) => count >= fixture.config.knowledgeLimit).length, deliveredResultCounts.length),
      candidate_mean_result_count: ratio(candidateResultCounts.reduce((sum, count) => sum + count, 0), candidateResultCounts.length),
      candidate_full_result_set_rate: ratio(candidateResultCounts.filter((count) => count >= maxCandidateResultCount).length, candidateResultCounts.length),
      evaluation_ms: round(performance.now() - startedAt),
      samples
    };
  } finally {
    await rm(tempDataDir, { recursive: true, force: true });
  }
}

function fixtureArg(argv) {
  const index = argv.indexOf("--fixture");
  if (index < 0 || !argv[index + 1]) throw new Error("usage: node scripts/evaluate-recall-relevance.mjs --fixture <path>");
  return resolve(argv[index + 1]);
}

async function main() {
  const fixturePath = fixtureArg(process.argv.slice(2));
  const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
  process.stdout.write(`${JSON.stringify(await evaluateFixture(fixture))}\n`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
}
